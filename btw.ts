/**
 * /btw — ephemeral, read-only side questions for the current session.
 *
 * `/btw <question>` asks the active model one quick question about the ongoing
 * conversation and streams the answer into a floating overlay. It is safe to
 * run while the main agent is busy: the request has no tools, replays the
 * session as serialized text, and never writes to the session, the LLM context,
 * or the transcript. `/btw` with no argument replays the last answer from
 * memory; that memory is dropped whenever a session starts.
 *
 * Keyboard: Esc closes (aborting a live request) · Enter/q close once finished ·
 *           ↑↓/jk scroll · PgUp/PgDn half page · g/G top/bottom ·
 *           c copy · e insert into the editor
 */

import { uuidv7, type AssistantMessage, type Model, type TextContent, type UserMessage } from "@earendil-works/pi-ai";
import type { ExtensionAPI, ExtensionCommandContext, Theme } from "@earendil-works/pi-coding-agent";
import {
	convertToLlm,
	copyToClipboard,
	getMarkdownTheme,
	serializeConversation,
} from "@earendil-works/pi-coding-agent";
import {
	Key,
	Markdown,
	matchesKey,
	truncateToWidth,
	visibleWidth,
	wrapTextWithAnsi,
	type Component,
	type KeybindingsManager,
	type TUI,
} from "@earendil-works/pi-tui";

const BTW_SYSTEM_PROMPT = `You are answering a quick, ephemeral side question (/btw) that the user asked while an
ongoing coding session keeps running next to you. Your answer is shown in a temporary overlay and is
never added to the session history, so do not continue, take over, or re-plan the main task.

You have NO tools: you cannot read files, run commands, search the web, or inspect anything beyond
the session context you were given. Answer concisely and directly from that context, plus general
knowledge when it applies. If the question requires a file, command, or lookup that is not present in
the context, say so briefly instead of guessing.`;

interface BtwExchange {
	question: string;
	answer: string;
	modelLabel: string;
	timestamp: number;
}

type OverlayResult = { action: "close" } | { action: "insert"; text: string };

type BtwStatus = "streaming" | "done" | "error" | "recalled";

/** Streams one answer: forwards text deltas and resolves with the final answer text. */
type BtwStream = (signal: AbortSignal, onDelta: (delta: string) => void) => Promise<string>;

/** What the overlay needs to render: a live request or a replay of the last answer. */
interface OverlayRequest {
	question: string;
	modelLabel: string;
	/** Live request, or null when replaying the last answer. */
	stream: BtwStream | null;
	/** Answer shown immediately; empty while a live request streams. */
	answer: string;
}

const OVERLAY_OPTIONS = {
	anchor: "center",
	width: "80%",
	minWidth: 50,
	maxHeight: "75%",
	margin: 1,
} as const;

const SPINNER_FRAMES = ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"];
const SPINNER_INTERVAL_MS = 80;
const FEEDBACK_MS = 1_500;
const MAX_QUESTION_LINES = 4;
const MIN_BODY_ROWS = 4;
/** Rows around the question and body: two borders, header, three separators, footer. */
const CHROME_ROWS = 7;
const CONTEXT_TAIL_PREFIX = "[Earlier conversation omitted for length]\n\n";
const EMPTY_CONTEXT = "(No prior conversation in this session yet.)";
const DEFAULT_CONTEXT_WINDOW = 128_000;
const MAX_CONTEXT_CHARS = 160_000;
const MIN_CONTEXT_CHARS = 16_000;

// --------------------------------------------------------------- helpers

function modelLabel(model: Model<any>): string {
	return `${model.provider}/${model.id}`;
}

function errorMessage(error: unknown): string {
	if (error instanceof Error && error.message.trim().length > 0) return error.message;
	const text = String(error ?? "").trim();
	return text.length > 0 ? text : "Request failed";
}

function abortedError(): Error {
	const error = new Error("Request aborted");
	error.name = "AbortError";
	return error;
}

function assistantText(message: AssistantMessage | undefined): string {
	if (!message) return "";
	return message.content
		.filter((block): block is TextContent => block.type === "text")
		.map((block) => block.text)
		.join("");
}

/**
 * The conversation as plain text. Serialized text instead of a raw message
 * replay stays valid mid-turn, when a tool call has no result yet, and works
 * with no tool declarations for every provider.
 */
function readSessionContext(ctx: ExtensionCommandContext, model: Model<any>): string {
	// `buildSessionProjection()` is the read-only manager's `buildSessionContext()`:
	// same resolved messages, including compaction summaries.
	const { messages } = ctx.sessionManager.buildSessionProjection();
	const serialized = serializeConversation(convertToLlm(messages));
	if (serialized.trim().length === 0) return EMPTY_CONTEXT;

	const maxContextChars = Math.min(
		MAX_CONTEXT_CHARS,
		Math.max(MIN_CONTEXT_CHARS, Math.floor((model.contextWindow ?? DEFAULT_CONTEXT_WINDOW) * 2.5)),
	);
	if (serialized.length <= maxContextChars) return serialized;
	return `${CONTEXT_TAIL_PREFIX}${serialized.slice(-maxContextChars)}`;
}

/** Builds the one-shot request. `reasoning` stays unset so no thinking budget is spent. */
function createBtwStream(
	ctx: ExtensionCommandContext,
	model: Model<any>,
	question: string,
	contextText: string,
): BtwStream {
	return async (signal, onDelta) => {
		const userMessage: UserMessage = {
			role: "user",
			content: [
				{
					type: "text",
					text: `<session_context>\n${contextText}\n</session_context>\n\n<side_question>\n${question}\n</side_question>`,
				},
			],
			timestamp: Date.now(),
		};

		const stream = ctx.modelRegistry.streamSimple(
			model,
			{ systemPrompt: BTW_SYSTEM_PROMPT, messages: [userMessage] },
			{ signal, cacheRetention: "none", sessionId: uuidv7() },
		);

		let text = "";
		let finalMessage: AssistantMessage | undefined;

		for await (const event of stream) {
			if (event.type === "text_delta") {
				text += event.delta;
				onDelta(event.delta);
			} else if (event.type === "error") {
				if (signal.aborted) throw abortedError();
				throw new Error(event.error.errorMessage || "Request failed");
			} else if (event.type === "done") {
				finalMessage = event.message;
			}
		}

		if (signal.aborted) throw abortedError();
		// Providers that never emit text deltas still return the answer blocks on `done`.
		return text.length > 0 ? text : assistantText(finalMessage);
	};
}

function applyOverlayResult(ctx: ExtensionCommandContext, result: OverlayResult): void {
	if (result.action !== "insert" || result.text.trim().length === 0) return;
	ctx.ui.pasteToEditor(result.text);
	ctx.ui.notify("Inserted /btw answer into editor", "info");
}

function showOverlay(ctx: ExtensionCommandContext, request: OverlayRequest): Promise<OverlayResult> {
	return ctx.ui.custom<OverlayResult>(
		(tui, theme, keybindings, done) => {
			const overlay = new BtwOverlay({
				tui,
				theme,
				keybindings,
				done,
				question: request.question,
				modelLabel: request.modelLabel,
				stream: request.stream,
				answer: request.answer,
			});
			overlay.start();
			return overlay;
		},
		{ overlay: true, overlayOptions: OVERLAY_OPTIONS },
	);
}

// ----------------------------------------------------------- the overlay

interface BtwOverlayParams {
	tui: TUI;
	theme: Theme;
	keybindings: KeybindingsManager;
	done: (result: OverlayResult) => void;
	question: string;
	modelLabel: string;
	stream: BtwStream | null;
	answer: string;
}

/**
 * Floating box: header, question, scrollable answer viewport, footer. Every
 * rendered line is clipped to the width the TUI supplies, and cached child
 * output is only ever read or copied, never modified in place.
 */
class BtwOverlay implements Component {
	private readonly tui: TUI;
	private readonly theme: Theme;
	private readonly keybindings: KeybindingsManager;
	private readonly done: (result: OverlayResult) => void;
	private readonly question: string;
	private readonly modelLabel: string;
	private readonly stream: BtwStream | null;
	private readonly abortController = new AbortController();

	private status: BtwStatus;
	private answer: string;
	private errorText = "";
	private feedback = "";
	private spinnerFrame = 0;
	private spinnerTimer: ReturnType<typeof setInterval> | undefined;
	private feedbackTimer: ReturnType<typeof setTimeout> | undefined;
	private aborted = false;
	private finished = false;

	private scrollOffset = 0;
	private autoFollow: boolean;
	private maxScroll = 0;
	private viewportRows = MIN_BODY_ROWS;
	private totalRows = 0;

	private questionCache: { width: number; cap: number; lines: string[] } | undefined;
	private markdown: Markdown | undefined;
	private markdownText = "";
	private markdownWidth = -1;
	private markdownLines: readonly string[] = [];

	constructor(params: BtwOverlayParams) {
		this.tui = params.tui;
		this.theme = params.theme;
		this.keybindings = params.keybindings;
		this.done = params.done;
		this.question = params.question;
		this.modelLabel = params.modelLabel;
		this.stream = params.stream;
		this.status = params.stream ? "streaming" : "recalled";
		this.answer = params.stream ? "" : params.answer;
		this.autoFollow = params.stream !== null;
	}

	/** Starts the live request, if any. Call once, right after construction. */
	start(): void {
		if (!this.stream) return;
		this.startSpinner();
		void this.consume(this.stream);
	}

	// -- request ---------------------------------------------------------

	private async consume(stream: BtwStream): Promise<void> {
		// Covers stream creation and iteration: setup, network, and provider
		// failures land in the overlay instead of an unhandled rejection.
		try {
			const answer = await stream(this.abortController.signal, (delta) => {
				this.answer += delta;
				this.tui.requestRender();
			});
			if (this.aborted) return;
			this.answer = answer;
			this.status = "done";
		} catch (error) {
			if (this.aborted) return;
			this.status = "error";
			this.errorText = errorMessage(error);
		} finally {
			this.stopSpinner();
			this.tui.requestRender();
		}
	}

	// -- input -----------------------------------------------------------

	handleInput(data: string): void {
		const streaming = this.status === "streaming";

		if (matchesKey(data, Key.escape) || this.keybindings.matches(data, "tui.select.cancel")) {
			this.close();
			return;
		}

		if (!streaming && (matchesKey(data, Key.enter) || matchesKey(data, Key.return) || data === "q")) {
			this.close();
			return;
		}

		if (matchesKey(data, Key.up) || data === "k") {
			this.scrollBy(-1);
		} else if (matchesKey(data, Key.down) || data === "j") {
			this.scrollBy(1);
		} else if (matchesKey(data, Key.pageUp) || matchesKey(data, Key.ctrl("u"))) {
			this.scrollBy(-this.pageStep());
		} else if (matchesKey(data, Key.pageDown) || matchesKey(data, Key.ctrl("d"))) {
			this.scrollBy(this.pageStep());
		} else if (matchesKey(data, Key.home) || data === "g") {
			this.scrollTo(0);
		} else if (matchesKey(data, Key.end) || data === "G") {
			this.scrollTo(this.maxScroll);
		} else if (data === "c") {
			this.copyAnswer();
		} else if (data === "e") {
			this.insertAnswer();
		}
	}

	private pageStep(): number {
		return Math.max(1, Math.floor(this.viewportRows / 2));
	}

	private scrollBy(delta: number): void {
		this.scrollTo(this.scrollOffset + delta);
	}

	private scrollTo(offset: number): void {
		const next = Math.max(0, Math.min(offset, this.maxScroll));
		this.autoFollow = next >= this.maxScroll;
		this.scrollOffset = next;
		this.tui.requestRender();
	}

	private copyAnswer(): void {
		if (this.answer.trim().length === 0) return;
		copyToClipboard(this.answer).then(
			() => this.showFeedback(this.theme.fg("success", "Copied!")),
			(error: unknown) => this.showFeedback(this.theme.fg("error", `Copy failed: ${errorMessage(error)}`)),
		);
	}

	private insertAnswer(): void {
		if (this.answer.trim().length === 0) return;
		this.abortStream();
		this.finish({ action: "insert", text: this.answer });
	}

	private close(): void {
		this.abortStream();
		this.finish({ action: "close" });
	}

	private finish(result: OverlayResult): void {
		if (this.finished) return;
		this.finished = true;
		this.dispose();
		this.done(result);
	}

	// -- render ----------------------------------------------------------

	render(width: number): string[] {
		const w = Math.max(1, Math.floor(width));
		if (w < 4) return [truncateToWidth(this.theme.fg("dim", "/btw"), w, "")];

		const innerWidth = w - 2;
		const contentWidth = Math.max(1, innerWidth - 2);

		const maxOverlayHeight = Math.max(10, Math.floor(this.tui.terminal.rows * 0.75) - 2);
		const questionCap = Math.max(1, Math.min(MAX_QUESTION_LINES, maxOverlayHeight - CHROME_ROWS - MIN_BODY_ROWS));
		const question = this.questionLines(contentWidth, questionCap);
		const maxBodyHeight = Math.max(MIN_BODY_ROWS, maxOverlayHeight - CHROME_ROWS - question.length);

		const body = this.bodyLines(contentWidth);
		const bodyHeight = Math.min(maxBodyHeight, Math.max(MIN_BODY_ROWS, body.length));
		this.viewportRows = bodyHeight;
		this.totalRows = body.length;
		this.maxScroll = Math.max(0, body.length - bodyHeight);
		this.scrollOffset = this.autoFollow ? this.maxScroll : Math.min(this.scrollOffset, this.maxScroll);

		const rule = (left: string, right: string) => this.theme.fg("border", `${left}${"─".repeat(innerWidth)}${right}`);
		const lines: string[] = [rule("╭", "╮"), this.row(this.header(contentWidth), innerWidth), rule("├", "┤")];
		for (const line of question) lines.push(this.row(` ${line}`, innerWidth));
		lines.push(rule("├", "┤"));
		for (let row = 0; row < bodyHeight; row++) {
			const line = body[this.scrollOffset + row];
			lines.push(this.row(line === undefined ? "" : ` ${line}`, innerWidth));
		}
		lines.push(rule("├", "┤"), this.row(this.footer(contentWidth), innerWidth), rule("╰", "╯"));
		return lines;
	}

	invalidate(): void {
		this.questionCache = undefined;
		this.markdown = undefined;
		this.markdownText = "";
		this.markdownWidth = -1;
		this.markdownLines = [];
	}

	dispose(): void {
		this.aborted = true;
		this.stopSpinner();
		if (this.feedbackTimer) {
			clearTimeout(this.feedbackTimer);
			this.feedbackTimer = undefined;
		}
		if (!this.abortController.signal.aborted) this.abortController.abort();
	}

	/** One box row: border, content clipped and padded to `innerWidth`, border. */
	private row(content: string, innerWidth: number): string {
		const clipped = truncateToWidth(content, innerWidth, "");
		const fill = " ".repeat(Math.max(0, innerWidth - visibleWidth(clipped)));
		return `${this.theme.fg("border", "│")}${clipped}${fill}${this.theme.fg("border", "│")}`;
	}

	/** Title, model, and status; the model label gives up space so the badge stays visible. */
	private header(contentWidth: number): string {
		const title = "/btw";
		const badge = this.badge();
		const modelWidth = Math.max(0, contentWidth - 1 - visibleWidth(title) - 4 - visibleWidth(badge));
		const model = truncateToWidth(this.modelLabel, modelWidth, "…");
		return ` ${this.theme.fg("accent", this.theme.bold(title))}  ${this.theme.fg("dim", model)}  ${badge}`;
	}

	private badge(): string {
		switch (this.status) {
			case "streaming":
				return this.theme.fg("warning", `${this.spinner()} streaming...`);
			case "recalled":
				return this.theme.fg("dim", "recalled");
			case "error":
				return this.theme.fg("error", "error");
			default:
				return this.theme.fg("success", "done");
		}
	}

	private spinner(): string {
		return SPINNER_FRAMES[this.spinnerFrame % SPINNER_FRAMES.length] ?? "⠋";
	}

	private questionLines(contentWidth: number, cap: number): readonly string[] {
		const cached = this.questionCache;
		if (cached && cached.width === contentWidth && cached.cap === cap) return cached.lines;

		const prefixLabel = "Q: ";
		const prefixWidth = visibleWidth(prefixLabel);
		const prefix = this.theme.fg("accent", this.theme.bold(prefixLabel));
		const bodyWidth = Math.max(1, contentWidth - prefixWidth);
		const wrapped = wrapTextWithAnsi(this.question, bodyWidth);
		const capped = wrapped.slice(0, Math.max(1, cap));
		if (wrapped.length > capped.length) {
			const last = capped[capped.length - 1] ?? "";
			capped[capped.length - 1] = `${truncateToWidth(last, Math.max(1, bodyWidth - 1), "")}…`;
		}

		const lines = capped.map((line, index) => `${index === 0 ? prefix : " ".repeat(prefixWidth)}${line}`);
		this.questionCache = { width: contentWidth, cap, lines };
		return lines;
	}

	private bodyLines(contentWidth: number): readonly string[] {
		if (this.errorText.length > 0) {
			const error = wrapTextWithAnsi(this.theme.fg("error", this.errorText), contentWidth);
			// Keep whatever streamed before the failure visible under the error.
			return this.answer.length > 0 ? [...error, "", ...this.answerLines(contentWidth)] : error;
		}
		if (this.answer.length > 0) return this.answerLines(contentWidth);
		if (this.status === "streaming") {
			return [this.theme.fg("dim", `${this.spinner()} Thinking...`)];
		}
		return [this.theme.fg("dim", "(No answer returned.)")];
	}

	/** Markdown render is cached until the text or the available width changes. */
	private answerLines(contentWidth: number): readonly string[] {
		if (!this.markdown || this.markdownWidth !== contentWidth || this.markdownText !== this.answer) {
			const markdown = new Markdown(this.answer, 0, 0, getMarkdownTheme());
			this.markdown = markdown;
			this.markdownText = this.answer;
			this.markdownWidth = contentWidth;
			this.markdownLines = markdown.render(contentWidth);
		}
		return this.markdownLines;
	}

	private footer(contentWidth: number): string {
		const hints =
			this.status === "streaming"
				? "Esc cancel • ↑↓/PgUp/PgDn scroll"
				: "Esc/Enter/q close • c copy • e editor • ↑↓ scroll";
		const left = this.feedback.length > 0 ? this.feedback : this.theme.fg("dim", hints);
		const right = this.maxScroll > 0 ? this.theme.fg("dim", this.scrollLabel()) : "";
		const rightWidth = visibleWidth(right);
		const leftMax = Math.max(0, contentWidth - (rightWidth > 0 ? rightWidth + 1 : 0));
		const clippedLeft = truncateToWidth(left, leftMax, "…");
		const gap = Math.max(rightWidth > 0 ? 1 : 0, contentWidth - visibleWidth(clippedLeft) - rightWidth);
		return ` ${clippedLeft}${" ".repeat(gap)}${right} `;
	}

	private scrollLabel(): string {
		const start = this.scrollOffset + 1;
		const end = Math.min(this.totalRows, this.scrollOffset + this.viewportRows);
		return `${start}-${end}/${this.totalRows}`;
	}

	// -- timers ----------------------------------------------------------

	private startSpinner(): void {
		if (this.spinnerTimer) return;
		this.spinnerTimer = setInterval(() => {
			this.spinnerFrame = (this.spinnerFrame + 1) % SPINNER_FRAMES.length;
			this.tui.requestRender();
		}, SPINNER_INTERVAL_MS);
	}

	private stopSpinner(): void {
		if (!this.spinnerTimer) return;
		clearInterval(this.spinnerTimer);
		this.spinnerTimer = undefined;
	}

	private showFeedback(message: string): void {
		if (this.finished) return;
		this.feedback = message;
		if (this.feedbackTimer) clearTimeout(this.feedbackTimer);
		this.feedbackTimer = setTimeout(() => {
			this.feedbackTimer = undefined;
			this.feedback = "";
			this.tui.requestRender();
		}, FEEDBACK_MS);
		this.tui.requestRender();
	}

	private abortStream(): void {
		this.aborted = true;
		if (!this.abortController.signal.aborted) this.abortController.abort();
	}
}

// --------------------------------------------------------------- command

export default function btwExtension(pi: ExtensionAPI): void {
	let lastExchange: BtwExchange | null = null;

	// `session_start` covers every way a session arrives ("new", "resume",
	// "fork", "reload"), which is this API version's session-switch signal:
	// side answers must never leak between sessions.
	pi.on("session_start", () => {
		lastExchange = null;
	});

	pi.registerCommand("btw", {
		description: "Ask an ephemeral side question without affecting session history",
		handler: async (args, ctx) => {
			if (ctx.mode !== "tui" || !ctx.hasUI) {
				ctx.ui.notify("/btw requires interactive TUI mode", "error");
				return;
			}

			const question = args.trim();

			// `/btw` alone replays the last answer and never reaches the model.
			if (question.length === 0) {
				const exchange = lastExchange;
				if (!exchange) {
					ctx.ui.notify("Usage: /btw <question> (no previous /btw answer in this session)", "info");
					return;
				}
				const recalled = await showOverlay(ctx, {
					question: exchange.question,
					modelLabel: exchange.modelLabel,
					stream: null,
					answer: exchange.answer,
				});
				applyOverlayResult(ctx, recalled);
				return;
			}

			const model = ctx.model;
			if (!model) {
				ctx.ui.notify("No model selected", "error");
				return;
			}
			if (!ctx.modelRegistry.hasConfiguredAuth(model)) {
				ctx.ui.notify(`No authentication configured for ${model.provider}/${model.id}`, "error");
				return;
			}

			const label = modelLabel(model);
			const ask = createBtwStream(ctx, model, question, readSessionContext(ctx, model));

			// Only a request that finished without an abort becomes the recall buffer.
			const outcome: { answer: string | null } = { answer: null };
			const stream: BtwStream = async (signal, onDelta) => {
				const answer = await ask(signal, onDelta);
				if (answer.trim().length > 0) outcome.answer = answer;
				return answer;
			};

			const result = await showOverlay(ctx, { question, modelLabel: label, stream, answer: "" });
			applyOverlayResult(ctx, result);

			if (outcome.answer) {
				lastExchange = { question, answer: outcome.answer, modelLabel: label, timestamp: Date.now() };
			}
		},
	});
}
