/**
 * Todo Tracker — an always-visible task list for the Pi TUI, scoped to the
 * request being worked on.
 *
 * Three pieces:
 *   1. A `todo` tool the model calls to add / start / complete tasks.
 *   2. A widget pinned above the editor, so the list stays on screen while the
 *      agent works.
 *   3. A `/todos` screen for interactive editing.
 *
 * The list tracks one request at a time: when a new prompt arrives, completed
 * tasks from the previous request are flushed so the panel only shows the work
 * in flight (unfinished tasks carry over; ids restart at #1 when none do).
 * Steer/follow-up messages keep feeding the request already in flight and never
 * flush.
 *
 * State lives in tool-result `details`, which makes it branch-aware: jump to an
 * earlier point in the tree with /tree and the list rewinds to what it was at
 * that moment. The per-request flush and edits made by the user in /todos are
 * appended as custom entries and replayed in the same pass.
 */

import { StringEnum } from "@earendil-works/pi-ai";
import type { ExtensionAPI, ExtensionContext, ExtensionUIContext, Theme } from "@earendil-works/pi-coding-agent";
import { Text, matchesKey, truncateToWidth, visibleWidth, type Component, type TUI } from "@earendil-works/pi-tui";
import { Type } from "typebox";

const WIDGET_KEY = "todo-tracker";
const CUSTOM_ENTRY = "todo-tracker";
const MAX_ROWS = 6;
/** Line budget for the read-only history below the current list in /todos. */
const MAX_HISTORY_LINES = 30;

// ---------------------------------------------------------------- state model

type TodoStatus = "pending" | "active" | "done";

interface Todo {
	id: number;
	text: string;
	status: TodoStatus;
}

type TodoAction = "list" | "add" | "start" | "complete" | "reopen" | "remove" | "clear";

interface TodoDetails {
	action: TodoAction;
	todos: Todo[];
	nextId: number;
	error?: string;
}

/** Payload of the `todo-tracker` custom entry: user edits and per-request flushes. */
interface TodoEntryData {
	todos: Todo[];
	nextId: number;
	/** Set on the entry a new request writes: the list it dropped, for /todos history. */
	flushed?: PastList | number;
	/** What the user did in /todos, rendered in the transcript. */
	note?: string;
}

/** One flushed list, kept so /todos can show earlier requests again. */
interface PastList {
	/** The tasks as they were when flushed; empty for entries written before this. */
	todos: Todo[];
	/** How many tasks were flushed, even when their text was not recorded. */
	count: number;
	/** How many tasks the list had in total, so carry-over is visible. */
	total: number;
	at: number;
}

/** Live agent state, purely for display — never persisted. */
interface Live {
	working: boolean;
	activity?: string;
}

const TodoParams = Type.Object({
	action: StringEnum(["list", "add", "start", "complete", "reopen", "remove", "clear"] as const, {
		description: "Operation to perform",
	}),
	text: Type.Optional(Type.String({ description: "Task text. Required for 'add'." })),
	id: Type.Optional(Type.Number({ description: "Task id. Required for start/complete/reopen/remove." })),
});

// ------------------------------------------------------------------ utilities

const SYMBOL: Record<TodoStatus, string> = { active: "◉", pending: "○", done: "✓" };

/** A one-line summary of what the agent is doing right now, or undefined when idle. */
function activityLabel(live: Live): string | undefined {
	if (!live.working) return undefined;
	return live.activity ? live.activity : "thinking";
}

/** The task to highlight: the one marked active, else the first pending while working. */
function highlight(todos: Todo[], live: Live): Todo | undefined {
	const active = todos.find((t) => t.status === "active");
	if (active) return active;
	if (!live.working) return undefined;
	return todos.find((t) => t.status === "pending");
}

function statusText(status: TodoStatus): string {
	return status === "done" ? "completed" : status === "active" ? "in progress" : "pending";
}

/** One-line summary of the earlier requests, or "" when nothing has been flushed yet. */
function historyText(history: PastList[]): string {
	if (history.length === 0) return "";
	const tasks = history.reduce((sum, list) => sum + list.count, 0);
	return `${history.length} earlier list${history.length === 1 ? "" : "s"} · ${tasks} done`;
}

/** "just now" / "4m ago" / "2h ago" / "5d ago" for a flush timestamp. */
function relativeTime(at: number): string {
	if (!at) return "";
	const seconds = Math.max(0, Math.round((Date.now() - at) / 1000));
	if (seconds < 60) return "just now";
	if (seconds < 3600) return `${Math.round(seconds / 60)}m ago`;
	if (seconds < 86400) return `${Math.round(seconds / 3600)}h ago`;
	return `${Math.round(seconds / 86400)}d ago`;
}

/** Render `right` flush against the edge, with `left` at the start of `width`. */
function alignRow(left: string, right: string, width: number, pad = " "): string {
	const gap = Math.max(1, width - visibleWidth(left) - visibleWidth(right));
	return left + pad.repeat(gap) + right;
}

// -------------------------------------------------------------- list renderer

/**
 * The persistent panel. Reads through `read()` so it always renders live state
 * without the tracker having to hand it a fresh snapshot on every change.
 */
class TrackerPanel implements Component {
	private cacheKey?: string;
	private cacheLines?: string[];

	constructor(
		private readonly read: () => { todos: Todo[]; live: Live; history: PastList[] },
		private readonly theme: Theme,
	) {}

	handleInput(): void {
		// Display only. The editor keeps input.
	}

	render(width: number): string[] {
		const { todos, live, history: flushed } = this.read();
		const done = todos.filter((t) => t.status === "done").length;
		const activity = activityLabel(live);
		const hot = highlight(todos, live);

		// Every input that affects the output is in the key, so this only
		// recomputes when something actually changed.
		const key = `${width}|${todos.map((t) => `${t.id}${t.status}${t.text}`).join("")}|${activity ?? ""}|${hot?.id ?? ""}|${flushed.length}|${flushed.reduce((n, l) => n + l.count, 0)}`;
		if (this.cacheKey === key && this.cacheLines) return this.cacheLines;

		const th = this.theme;
		const lines: string[] = [];

		const history = historyText(flushed);
		const left = ` ${th.fg("accent", "Tasks")} ${th.fg("muted", `${done}/${todos.length}`)}${history ? th.fg("dim", `  ${history}`) : ""}`;
		const right = activity ? `${th.fg("accent", "▪")} ${th.fg("muted", activity)}` : "";
		lines.push(truncateToWidth(alignRow(left, right, width), width));

		if (todos.length === 0) {
			lines.push(truncateToWidth(`   ${th.fg("dim", "No tasks yet — ask the agent to plan some.")}`, width));
			this.cache(key, lines);
			return lines;
		}

		// Show the highlighted row, then work down. Keeps the panel a fixed
		// height no matter how long the list grows.
		const order = todos
			.map((t, i) => ({ t, i }))
			.sort((a, b) => {
				if (a.t === hot) return -1;
				if (b.t === hot) return 1;
				return a.t.status === "done" ? 1 : b.t.status === "done" ? -1 : a.i - b.i;
			});

		for (const { t } of order.slice(0, MAX_ROWS)) {
			const isHot = t === hot;
			const symbol = isHot && live.working ? th.fg("accent", "◆") : th.fg(statusColor(t.status), SYMBOL[t.status]);
			const id = th.fg(isHot ? "accent" : "dim", String(t.id).padStart(2));
			const text = th.fg(t.status === "done" ? "dim" : isHot ? "text" : "muted", t.text);
			lines.push(truncateToWidth(`  ${symbol} ${id}  ${text}`, width));
		}

		if (todos.length > MAX_ROWS) {
			lines.push(truncateToWidth(`     ${th.fg("dim", `+${todos.length - MAX_ROWS} more  (run /todos)`)}`, width));
		}

		this.cache(key, lines);
		return lines;
	}

	invalidate(): void {
		this.cacheKey = undefined;
		this.cacheLines = undefined;
	}

	private cache(key: string, lines: string[]): void {
		this.cacheKey = key;
		this.cacheLines = lines;
	}
}

function statusColor(status: TodoStatus): "success" | "accent" | "dim" {
	return status === "done" ? "success" : status === "active" ? "accent" : "dim";
}

// ------------------------------------------------------------ modal list view

/** Full-screen editor for the current request's list, with earlier requests below it. */
class TodoScreen implements Component {
	private cursor = 0;
	private message?: string;

	constructor(
		private readonly read: () => Todo[],
		private readonly readHistory: () => PastList[],
		private readonly theme: Theme,
		private readonly commit: (todos: Todo[], note?: string) => void,
		private readonly close: () => void,
	) {
		const active = this.read().findIndex((t) => t.status === "active");
		if (active >= 0) this.cursor = active;
	}

	handleInput(data: string): void {
		const todos = this.read();

		if (matchesKey(data, "escape") || matchesKey(data, "ctrl+c")) {
			this.close();
			return;
		}
		if (todos.length === 0) return;

		if (matchesKey(data, "up") || data === "k") this.cursor = (this.cursor - 1 + todos.length) % todos.length;
		else if (matchesKey(data, "down") || data === "j") this.cursor = (this.cursor + 1) % todos.length;
		else if (matchesKey(data, "space")) this.mutate("toggled");
		else if (matchesKey(data, "enter")) this.mutate("started");
		else if (data === "d") this.mutate("removed");
		else if (data === "c") this.mutate("cleared");
	}

	/** Apply an edit to a copy, commit it, and hold the cursor steady. */
	private mutate(kind: "toggled" | "started" | "removed" | "cleared"): void {
		const todos = this.read().map((t) => ({ ...t }));
		let note: string;

		switch (kind) {
			case "cleared":
				this.cursor = 0;
				this.apply([], "Cleared all tasks");
				return;
			case "removed": {
				const [gone] = todos.splice(this.cursor, 1);
				note = `Removed #${gone.id}`;
				this.cursor = Math.min(this.cursor, todos.length - 1);
				break;
			}
			case "started":
				// Exactly one task is ever "in progress".
				for (const t of todos) if (t.status === "active") t.status = "pending";
				todos[this.cursor].status = todos[this.cursor].status === "done" ? "done" : "active";
				note = `#${todos[this.cursor].id} ${statusText(todos[this.cursor].status)}`;
				break;
			case "toggled": {
				const t = todos[this.cursor];
				t.status = t.status === "done" ? "pending" : "done";
				note = `#${t.id} ${statusText(t.status)}`;
				break;
			}
		}

		this.cursor = Math.max(0, Math.min(this.cursor, todos.length - 1));
		this.apply(todos, note);
	}

	private apply(todos: Todo[], note: string): void {
		this.message = note;
		this.commit(todos, note);
	}

	invalidate(): void {
		// State comes from `read()` on every render; nothing cached here.
	}

	render(width: number): string[] {
		const th = this.theme;
		const todos = this.read();
		const history = this.readHistory();
		const done = todos.filter((t) => t.status === "done").length;
		const lines: string[] = [];

		lines.push("");
		const title = th.fg("accent", " Tasks ");
		const count = th.fg("muted", `${done}/${todos.length}`);
		const summary = historyText(history);
		const headline = summary ? th.fg("dim", ` · ${summary}`) : "";
		lines.push(truncateToWidth(th.fg("borderMuted", "───") + title + count + headline, width));
		lines.push("");

		// Current request: the only editable group.
		lines.push(truncateToWidth(`${th.fg("accent", "▸")} ${th.fg("accent", "Current request")}`, width));
		if (todos.length === 0) {
			lines.push(truncateToWidth(`    ${th.fg("dim", "No tasks yet — the agent plans them as it works.")}`, width));
		}
		for (const [i, t] of todos.entries()) {
			const selected = i === this.cursor;
			const pointer = selected ? th.fg("accent", "▸") : " ";
			const symbol = th.fg(statusColor(t.status), SYMBOL[t.status]);
			const id = th.fg("dim", String(t.id).padStart(2));
			const label = th.fg(t.status === "done" ? "dim" : "text", t.text);
			lines.push(truncateToWidth(` ${pointer} ${symbol} ${id}  ${label}`, width));
		}

		// Earlier requests: newest first, read-only, newest within the line budget.
		if (history.length > 0) {
			lines.push("");
			let budget = MAX_HISTORY_LINES;
			let hidden = 0;
			for (const [i, list] of history.entries()) {
				const stamp = relativeTime(list.at);
				const carried = list.total - list.count;
				const summary = list.todos.length > 0 ? `${list.count}/${list.total} done` : `${list.count} tasks`;
				const header = [
					`  ${th.fg("muted", `Request ${history.length - i}`)}`,
					th.fg("dim", `· ${summary}`),
					stamp ? th.fg("dim", ` · ${stamp}`) : "",
					carried > 0 ? th.fg("dim", ` · ${carried} carried over`) : "",
				].join("");
				const body =
					list.todos.length > 0
						? list.todos.map((t) => {
								const symbol = th.fg(statusColor(t.status), SYMBOL[t.status]);
								const id = th.fg("dim", String(t.id).padStart(2));
								return `    ${symbol} ${id}  ${th.fg("dim", t.text)}`;
							})
						: [`    ${th.fg("dim", `${list.count} task${list.count === 1 ? "" : "s"} (text not recorded)`)}`];
				if (budget < 1 + body.length) {
					hidden = history.length - i;
					break;
				}
				budget -= 1 + body.length;
				lines.push(truncateToWidth(header, width), ...body.map((line) => truncateToWidth(line, width)));
			}
			if (hidden > 0) {
				lines.push(truncateToWidth(`    ${th.fg("dim", `… ${hidden} earlier request${hidden === 1 ? "" : "s"} not shown`)}`, width));
			}
		}

		lines.push("");
		if (history.length > 0) lines.push(truncateToWidth(`  ${th.fg("dim", "Tasks under an earlier request are read-only.")}`, width));
		const hint = this.message ?? "↑/↓ move · space done · enter start · d delete · c clear · esc close";
		lines.push(truncateToWidth(`  ${th.fg("dim", hint)}`, width));
		lines.push("");

		return lines;
	}
}

// ------------------------------------------------------------------ extension

export default function todoTracker(pi: ExtensionAPI) {
	let todos: Todo[] = [];
	let nextId = 1;
	let history: PastList[] = [];
	let live: Live = { working: false };

	// Widget wiring. The factory only runs when the TUI actually builds the panel,
	// so these stay undefined in print/json/rpc modes.
	let ui: ExtensionUIContext | undefined;
	let panel: TrackerPanel | undefined;
	let panelTui: TUI | undefined;
	let widgetInstalled = false;

	const readTodos = () => todos;
	const readHistory = () => history;
	const readView = () => ({ todos, live, history });

	function refresh(): void {
		panel?.invalidate();
		panelTui?.requestRender();
	}

	/** Single source of the panel factory, shared by install and `/todos show`. */
	function panelFactory() {
		return (tui: TUI, theme: Theme) => {
			panelTui = tui;
			panel = new TrackerPanel(readView, theme);
			return panel;
		};
	}

	function installWidget(context: ExtensionContext): void {
		if (widgetInstalled || context.mode !== "tui") return;
		widgetInstalled = true;
		ui = context.ui;
		context.ui.setWidget(WIDGET_KEY, panelFactory(), { placement: "aboveEditor" });
	}

	/** Replay the branch in order: tool results and custom entries alike. */
	function reconstruct(ctx: ExtensionContext): void {
		todos = [];
		nextId = 1;
		history = [];

		for (const entry of ctx.sessionManager.getBranch()) {
			if (entry.type === "message") {
				const msg = entry.message;
				if (msg.role !== "toolResult" || msg.toolName !== "todo") continue;
				const details = msg.details as TodoDetails | undefined;
				if (details) {
					todos = details.todos;
					nextId = details.nextId;
				}
			} else if (entry.type === "custom" && entry.customType === CUSTOM_ENTRY) {
				const data = entry.data as TodoEntryData | undefined;
				if (!data?.todos) continue;
				todos = data.todos;
				nextId = data.nextId ?? nextId;
				// Entries written before task-level history only stored a count.
				const flushed = data.flushed;
				if (typeof flushed === "number") history.unshift({ todos: [], count: flushed, total: flushed, at: 0 });
				else if (flushed) history.unshift({ todos: flushed.todos, count: flushed.todos.length, total: flushed.total ?? flushed.todos.length, at: flushed.at });
			}
		}
		refresh();
	}

	/**
	 * New request: drop the previous request's completed tasks so the panel only
	 * tracks the work in flight. Unfinished tasks carry over with their ids, and
	 * numbering restarts at 1 only when nothing survived. Recorded as a custom
	 * entry so `/tree` and reloads replay it. Returns the note for the model, or
	 * undefined when there was nothing to flush.
	 */
	function flushCompleted(): string | undefined {
		const dropped = todos.filter((t) => t.status === "done");
		if (dropped.length === 0) return undefined;

		const total = todos.length;
		todos = todos.filter((t) => t.status !== "done");
		if (todos.length === 0) nextId = 1;

		// Keep the dropped list so /todos can show it under earlier requests.
		const past: PastList = { todos: dropped.map((t) => ({ ...t })), count: dropped.length, total, at: Date.now() };
		history.unshift(past);

		const droppedLabel = `${dropped.length} completed task${dropped.length === 1 ? " was" : "s were"} discarded`;
		const note =
			todos.length === 0
				? `Task list: this is a new user request. The old list is gone — ${droppedLabel} and numbering restarts at #1. Plan this request's tasks with todo add(...) before doing the work.`
				: `Task list: this is a new user request. ${droppedLabel}; the unfinished tasks carried over (${todos
						.map((t) => `#${t.id}`)
						.join(", ")}), so add only this request's new tasks and keep going from #${nextId}.`;

		pi.appendEntry<TodoEntryData>(CUSTOM_ENTRY, { todos: [...todos], nextId, flushed: past });
		refresh();
		return note;
	}

	// --------------------------------------------------------------- lifecycle

	pi.on("session_start", async (_event, ctx) => {
		reconstruct(ctx);
		installWidget(ctx);
	});
	pi.on("session_tree", async (_event, ctx) => reconstruct(ctx));

	pi.on("session_shutdown", async () => {
		// Idempotent: reload, session switch and Ctrl+C can all land here.
		widgetInstalled = false;
		ui?.setWidget(WIDGET_KEY, undefined);
		panel = undefined;
		panelTui = undefined;
		todos = [];
		nextId = 1;
		history = [];
		live = { working: false };
	});

	// `before_agent_start` fires exactly once per user prompt — not for steer /
	// follow-up messages, retries or compaction — so it is where the next
	// request begins. Flush the finished work and say so to the model.
	pi.on("before_agent_start", async (event) => {
		const note = flushCompleted();
		if (note) event.systemPromptOptions.promptGuidelines.push(note);
	});

	// Live agent activity, for the indicator in the panel header.
	pi.on("agent_start", async () => {
		live.working = true;
		live.activity = undefined;
		refresh();
	});
	pi.on("agent_end", async () => {
		live = { working: false };
		refresh();
	});
	pi.on("tool_execution_start", async (event) => {
		if (event.toolName === "todo") return;
		live.activity = event.toolName;
		refresh();
	});
	pi.on("tool_execution_end", async (event) => {
		if (live.activity === event.toolName) live.activity = undefined;
		refresh();
	});

	// ------------------------------------------------------------------- tool

	pi.registerTool({
		name: "todo",
		label: "Todo",
		description: [
			"Track the task list for the request the user just made, and keep them able to see progress.",
			"Use it for any work with two or more steps.",
			"The list covers one request at a time: when the next prompt arrives, completed tasks are",
			"discarded and numbering restarts at #1 (unfinished tasks carry over). So plan each new",
			"request's tasks fresh — never append to, or keep numbering on from, the previous list.",
			"Actions:",
			'  add(text) — plan a task. Add the whole plan up front.',
			"  start(id) — mark the task you are working on right now (only one at a time).",
			"  complete(id) — mark a task finished.",
			"  reopen(id) — move a completed task back to pending.",
			"  remove(id) — delete a task.",
			"  clear — delete every task.",
			"  list — read the current list.",
			"Keep it accurate: start before doing the work, complete immediately after.",
		].join("\n"),
		parameters: TodoParams,

		async execute(_toolCallId, params) {
			const fail = (error: string): { content: { type: "text"; text: string }[]; details: TodoDetails } => ({
				content: [{ type: "text", text: `Error: ${error}` }],
				details: { action: params.action, todos: [...todos], nextId, error },
			});

			switch (params.action) {
				case "list":
					return {
						content: [{ type: "text", text: formatList(todos) }],
						details: { action: "list", todos: [...todos], nextId },
					};

				case "add": {
					if (!params.text?.trim()) return fail("text is required for add");
					const todo: Todo = { id: nextId++, text: params.text.trim(), status: "pending" };
					todos.push(todo);
					return {
						content: [{ type: "text", text: `Added #${todo.id}: ${todo.text}` }],
						details: { action: "add", todos: [...todos], nextId },
					};
				}

				case "start": {
					if (params.id === undefined) return fail("id is required for start");
					const todo = todos.find((t) => t.id === params.id);
					if (!todo) return fail(`task #${params.id} not found`);
					// Exactly one task in progress at a time.
					for (const t of todos) if (t.status === "active") t.status = "pending";
					todo.status = todo.status === "done" ? "done" : "active";
					return {
						content: [{ type: "text", text: `#${todo.id} ${statusText(todo.status)}` }],
						details: { action: "start", todos: [...todos], nextId },
					};
				}

				case "complete": {
					if (params.id === undefined) return fail("id is required for complete");
					const todo = todos.find((t) => t.id === params.id);
					if (!todo) return fail(`task #${params.id} not found`);
					todo.status = "done";
					return {
						content: [{ type: "text", text: `#${todo.id} completed` }],
						details: { action: "complete", todos: [...todos], nextId },
					};
				}

				case "reopen": {
					if (params.id === undefined) return fail("id is required for reopen");
					const todo = todos.find((t) => t.id === params.id);
					if (!todo) return fail(`task #${params.id} not found`);
					todo.status = "pending";
					return {
						content: [{ type: "text", text: `#${todo.id} reopened` }],
						details: { action: "reopen", todos: [...todos], nextId },
					};
				}

				case "remove": {
					if (params.id === undefined) return fail("id is required for remove");
					const index = todos.findIndex((t) => t.id === params.id);
					if (index === -1) return fail(`task #${params.id} not found`);
					const [gone] = todos.splice(index, 1);
					return {
						content: [{ type: "text", text: `Removed #${gone.id}` }],
						details: { action: "remove", todos: [...todos], nextId },
					};
				}

				case "clear": {
					const count = todos.length;
					todos = [];
					nextId = 1;
					return {
						content: [{ type: "text", text: `Cleared ${count} task(s)` }],
						details: { action: "clear", todos: [], nextId: 1 },
					};
				}
			}
		},

		renderCall(args, theme) {
			let text = theme.fg("toolTitle", theme.bold("todo ")) + theme.fg("muted", args.action);
			if (args.text) text += ` ${theme.fg("dim", `"${args.text}"`)}`;
			if (args.id !== undefined) text += ` ${theme.fg("accent", `#${args.id}`)}`;
			return new Text(text, 0, 0);
		},

		renderResult(result, { expanded }, theme) {
			const details = result.details as TodoDetails | undefined;
			if (!details) return new Text("", 0, 0);
			if (details.error) return new Text(theme.fg("error", details.error), 0, 0);

			if (details.action === "list") {
				return new Text(formatList(details.todos), 0, 0);
			}

			const first = result.content[0];
			const message = first?.type === "text" ? first.text : "";
			return new Text(theme.fg("success", "✓ ") + theme.fg("muted", message), 0, 0);
		},
	});

	// --------------------------------------------------------------- commands

	pi.registerCommand("todos", {
		description: "Open the current request's task list (hide|show to toggle the always-on panel)",
		handler: async (args, ctx) => {
			const verb = args.trim().toLowerCase();

			if (verb === "hide" || verb === "show") {
				if (ctx.mode === "tui") {
					ctx.ui.setWidget(WIDGET_KEY, verb === "show" ? panelFactory() : undefined);
					panel = undefined;
					panelTui = undefined;
				}
				ctx.ui.notify(`Task panel ${verb === "show" ? "shown" : "hidden"}`, "info");
				return;
			}

			if (ctx.mode !== "tui") {
				ctx.ui.notify(formatHistory(todos, history), "info");
				return;
			}

			await ctx.ui.custom<void>((_tui, theme, _kb, done) => {
				return new TodoScreen(
					readTodos,
					readHistory,
					theme,
					(next, note) => {
						todos = next;
						// User edits are custom entries: kept out of model context
						// but replayed on branch reconstruction.
						pi.appendEntry<TodoEntryData>(CUSTOM_ENTRY, { todos: next, nextId, note });
						refresh();
						if (note && ctx.hasUI) ctx.ui.notify(note, "info");
					},
					() => done(),
				);
			});
		},
	});

	// Flushes and /todos edits are durable session entries; draw them dimly so
	// the transcript explains why the list changed.
	pi.registerEntryRenderer<TodoEntryData>(CUSTOM_ENTRY, (entry, _options, theme) => {
		const data = entry.data;
		if (!data) return undefined;
		const flushed = data.flushed;
		if (flushed) {
			const n = typeof flushed === "number" ? flushed : flushed.count;
			return new Text(theme.fg("dim", `task list reset for a new request · ${n} completed task${n === 1 ? "" : "s"} flushed`), 0, 0);
		}
		if (data.note) return new Text(theme.fg("dim", `task list edited by user · ${data.note}`), 0, 0);
		return undefined;
	});
}

function formatList(todos: Todo[]): string {
	if (todos.length === 0) return "No tasks.";
	return todos.map((t) => `[${SYMBOL[t.status]}] #${t.id}: ${t.text} (${statusText(t.status)})`).join("\n");
}

/** Same grouped view as /todos, for modes with no terminal UI. */
function formatHistory(todos: Todo[], history: PastList[]): string {
	const blocks: string[] = [`Current request:\n${formatList(todos)}`];
	history.forEach((list, i) => {
		const carried = list.total - list.count;
		const head = `Request ${history.length - i} (${list.count}/${list.total} done${carried > 0 ? `, ${carried} carried into the current request` : ""}):`;
		blocks.push(list.todos.length > 0 ? `${head}\n${formatList(list.todos)}` : head);
	});
	return blocks.join("\n\n");
}