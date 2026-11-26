/**
 * ask_user — Claude Code / Codex style structured clarification interview.
 *
 * The model calls this with a short list of questions instead of guessing.
 * The user answers in a panel that mounts into pi's editor container, so it
 * appears at the bottom of the screen where the input box normally is.
 * Answers come back as the tool result, so the turn continues without the user
 * typing a message.
 *
 * Keyboard: ↑↓/jk move · 1-9 pick · space toggles (multi) · Enter confirms
 *           Tab/←→/Backspace navigate · Esc cancels · the "Something else" row
 *           is a text field: just type on that line, Enter saves
 */

import type { ExtensionAPI, Theme } from "@earendil-works/pi-coding-agent";
import {
	Input,
	Key,
	type KeybindingsManager,
	matchesKey,
	Text,
	truncateToWidth,
	type TUI,
	visibleWidth,
	wrapTextWithAnsi,
} from "@earendil-works/pi-tui";
import { Type } from "typebox";

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

interface Option {
	value: string;
	label: string;
	description?: string;
	recommended?: boolean;
}

interface Question {
	id: string;
	header: string;
	question: string;
	options: Option[];
	multiSelect: boolean;
	allowFreeText: boolean;
	required: boolean;
}

interface Answer {
	id: string;
	header: string;
	labels: string[];
	indices: number[];
	freeText?: string;
}

interface InterviewResult {
	title: string;
	answers: Answer[];
	cancelled: boolean;
}

/** Render-only option: a normal choice or the "something else" escape hatch. */
interface RenderOption {
	label: string;
	description?: string;
	recommended?: boolean;
	free?: true;
}

/** One question's collected state, kept while the panel is open. */
interface Slot {
	indices: number[]; // 0-based indices into Question.options
	note: string; // inline "Something else" / open-ended answer
}

// ---------------------------------------------------------------------------
// Schema
// ---------------------------------------------------------------------------

const OptionSchema = Type.Object({
	value: Type.String({ description: "Machine-readable value recorded when chosen" }),
	label: Type.String({ description: "Short label shown to the user (a few words)" }),
	description: Type.Optional(Type.String({ description: "One line explaining the consequence" })),
	recommended: Type.Optional(
		Type.Boolean({ description: "Mark this as your recommended choice; it renders as '(Recommended)'" }),
	),
});

const QuestionSchema = Type.Object({
	id: Type.String({ description: "Stable identifier used in the answer summary" }),
	header: Type.Optional(Type.String({ description: "1-3 word label shown in the progress strip" })),
	question: Type.String({ description: "The question text shown to the user" }),
	options: Type.Optional(
		Type.Array(OptionSchema, { description: "Choices to offer. Omit for an open-ended question." }),
	),
	multiSelect: Type.Optional(Type.Boolean({ description: "Allow picking several options (default false)" })),
	allowFreeText: Type.Optional(
		Type.Boolean({ description: "Offer a 'Something else' entry (default true)" }),
	),
	required: Type.Optional(Type.Boolean({ description: "Must be answered before submit (default true)" })),
});

const InterviewParams = Type.Object({
	title: Type.Optional(Type.String({ description: "Short header for the panel, e.g. 'Confirm the plan'" })),
	questions: Type.Array(QuestionSchema, { description: "1-5 questions to ask, asked in order" }),
	note: Type.Optional(Type.String({ description: "Extra context line shown above the first question" })),
});

const MAX_QUESTIONS = 5;

function textOnly(message: string, details: InterviewResult): {
	content: { type: "text"; text: string }[];
	details: InterviewResult;
} {
	return { content: [{ type: "text", text: message }], details };
}

function renderOptionsFor(q: Question): RenderOption[] {
	const out: RenderOption[] = q.options.map((o) => ({
		label: o.label,
		description: o.description,
		recommended: o.recommended,
	}));
	if (q.allowFreeText) out.push({ label: "Something else…", free: true });
	return out;
}

// ---------------------------------------------------------------------------
// Extension
// ---------------------------------------------------------------------------

export default function askUserInterview(pi: ExtensionAPI) {
	pi.registerTool({
		name: "ask_user",
		label: "Ask User",
		description:
			"Ask the user a short batch of structured questions and get their answers back as the tool result. " +
			"Use this BEFORE acting whenever the request is ambiguous, has multiple viable interpretations, or " +
			"commits you to a scope/approach/interface that the user should pick. " +
			"Prefer it over asking in plain text: it is faster for the user and does not end your turn. " +
			"Give 2-4 mutually exclusive options per question with one-line consequences, keep each option label to a few words, " +
			"and set `recommended: true` on the one you actually suggest (it renders as '(Recommended)'). " +
			"Set multiSelect when several answers can be true at once, and omit options for an open-ended question. " +
			"Do not use it for progress updates or for facts you can look up yourself.",
		promptSnippet: "ask_user — ask the user structured multiple-choice questions and get answers back in-turn.",
		promptGuidelines: [
			"Use `ask_user` to clarify ambiguity instead of guessing or asking in prose; it returns answers without ending the turn.",
			"Give 2-4 concrete options per question with a short description of each consequence, and set `multiSelect` when several apply.",
			"When you have a clear preference, mark at most one option per question with `recommended: true`; it renders as '(Recommended)'. Do not put '(Recommended)' in the label itself.",
			"Ask at most one batch per decision point, and drop the tool entirely when the request is already unambiguous.",
		],
		parameters: InterviewParams,
		executionMode: "sequential",

		async execute(_toolCallId, params, signal, _onUpdate, ctx) {
			const title = params.title?.trim() || "A few questions";

			// -- guard rails ------------------------------------------------------
			if (!Array.isArray(params.questions) || params.questions.length === 0) {
				return textOnly("ask_user: no questions provided. Skip the tool and proceed.", {
					title,
					answers: [],
					cancelled: true,
				});
			}
			if (params.questions.length > MAX_QUESTIONS) {
				return textOnly(
					`ask_user: ${params.questions.length} questions is above the limit of ${MAX_QUESTIONS}. Ask the most important ones only.`,
					{ title, answers: [], cancelled: true },
				);
			}

			const questions: Question[] = params.questions.slice(0, MAX_QUESTIONS).map((q, i) => ({
				id: q.id || `q${i + 1}`,
				header: (q.header || q.id || `Q${i + 1}`).trim().slice(0, 24),
				question: q.question,
				options: q.options ?? [],
				multiSelect: q.multiSelect === true,
				allowFreeText: q.allowFreeText !== false,
				required: q.required !== false,
			}));

			const unusable = questions.find((q) => q.options.length === 0 && !q.allowFreeText);
			if (unusable) {
				return textOnly(`ask_user: question "${unusable.id}" has neither options nor free text.`, {
					title,
					answers: [],
					cancelled: true,
				});
			}

			// -- non-interactive fallback ----------------------------------------
			if (ctx.mode !== "tui") {
				const lines = [`I need your input before I proceed (${title}):`, ""];
				questions.forEach((q, i) => {
					lines.push(`${i + 1}. ${q.question}`);
					q.options.forEach((o, j) =>
						lines.push(
							`   ${j + 1}) ${o.label}${o.recommended ? " (Recommended)" : ""}${o.description ? ` — ${o.description}` : ""}`,
						),
					);
					if (q.allowFreeText && q.options.length > 0) lines.push(`   ${q.options.length + 1}) Something else…`);
				});
				lines.push("", "End your turn now and ask the user to reply with their choices.");
				return textOnly(lines.join("\n"), { title, answers: [], cancelled: true });
			}

			// -- collect ----------------------------------------------------------
			const slots = new Map<string, Slot>();
			for (const q of questions) slots.set(q.id, { indices: [], note: "" });

			const slot = (id: string): Slot => slots.get(id)!;
			/** Has real content: a chosen option or written text. */
			const isAnswered = (q: Question): boolean => {
				const s = slot(q.id);
				return s.indices.length > 0 || s.note.trim().length > 0;
			};
			/** Questions still blocking the panel's submit. */
			const missingRequired = (): Question[] => questions.filter((q) => q.required && !isAnswered(q));

			const outcome = await ctx.ui.custom<{ cancelled: boolean }>((tui, theme, kb, done) =>
				buildPanel({ tui, theme, kb, done }),
			);

			if (signal?.aborted || outcome?.cancelled === true) {
				return textOnly(
					"ask_user: the user cancelled the interview. Do not ask again — continue with your best judgement, " +
						"or state the assumption you made in your next message.",
					{ title, answers: [], cancelled: true },
				);
			}

			// -- build the tool result -------------------------------------------
			const answers: Answer[] = questions
				.filter((q) => isAnswered(q))
				.map((q) => {
					const s = slot(q.id);
					const sorted = [...s.indices].sort((a, b) => a - b);
					return {
						id: q.id,
						header: q.header,
						labels: sorted.map((i) => q.options[i]?.label ?? String(i)),
						indices: sorted.map((i) => i + 1),
						freeText: s.note.trim() ? s.note.trim() : undefined,
					};
				});

			const lines = [`User answers (${title}):`];
			for (const a of answers) {
				const chosen = a.labels.map((l, i) => (a.indices[i] ? `${a.indices[i]}. ${l}` : l)).join(", ");
				const body = chosen ? (a.freeText ? `${chosen} + wrote: "${a.freeText}"` : chosen) : `wrote: "${a.freeText}"`;
				lines.push(`- ${a.header}: ${body}`);
			}
			return { content: [{ type: "text", text: lines.join("\n") }], details: { title, answers, cancelled: false } };

			// ----------------------------------------------------------------------
			// The panel itself. It owns the whole interaction, including the inline
			// "Something else" text box, so picking that option opens the field right
			// there instead of deferring it until the panel closes.
			// ----------------------------------------------------------------------
			function buildPanel({
				tui,
				theme,
				kb,
				done,
			}: {
				tui: TUI;
				theme: Theme;
				kb: KeybindingsManager;
				done: (v: { cancelled: boolean }) => void;
			}) {
				let step = 0; // 0..questions.length-1, or questions.length for review
				let cursor = 0;
				let cachedLines: string[] | undefined;
				let focused = false;
				let finished = false;

				// The free-text option is an inline field on its own row. Only the row
				// under the cursor owns an Input; its value lives in the slot, so the
				// field is re-created with the text intact when you come back to it.
				let activeInline: { q: Question; input: Input } | undefined;

				const onReview = () => step === questions.length;
				const current = () => questions[step];
				const renderedFor = (q: Question) => renderOptionsFor(q);
				const currentInline = () => {
					if (!activeInline || onReview()) return undefined;
					const q = current();
					return q && q.id === activeInline.q.id ? activeInline : undefined;
				};

				function moveCaretToEnd(input: Input) {
					// Input has no public cursor setter, so replay whichever key is bound
					// to "move to line end" to put the caret after the existing text.
					for (const seq of ["\x1b[F", "\x05"] as const) {
						if (kb.matches(seq, "tui.editor.cursorLineEnd")) {
							input.handleInput(seq);
							break;
						}
					}
				}

				function blurInline() {
					if (!activeInline) return;
					// Leaving the row keeps whatever was typed, like a normal option.
					slot(activeInline.q.id).note = activeInline.input.getValue();
					activeInline.input.focused = false;
					activeInline = undefined;
				}

				function focusInline(q: Question): Input {
					if (activeInline?.q.id === q.id) {
						activeInline.input.focused = focused;
						return activeInline.input;
					}
					blurInline();

					const input = new Input({
						prompt: "",
						placeholder: q.options.length === 0 ? "Type your answer…" : "Something else…",
						placeholderStyle: (text) => theme.fg("dim", text),
					});
					const existing = slot(q.id).note;
					if (existing) {
						input.setValue(existing);
						moveCaretToEnd(input);
					}
					input.focused = focused;
					activeInline = { q, input };
					return input;
				}

				/** Keep the inline field in sync with the row the cursor is on. */
				function syncInlineFocus() {
					if (onReview()) {
						blurInline();
						return;
					}
					const q = current();
					if (!q || !q.allowFreeText || cursor !== q.options.length) {
						blurInline();
						return;
					}
					focusInline(q);
				}

				function refresh() {
					syncInlineFocus();
					cachedLines = undefined;
					tui.requestRender();
				}

				function finish(cancelledNow: boolean) {
					if (finished) return;
					finished = true;
					done({ cancelled: cancelledNow });
				}

				function goTo(next: number) {
					step = Math.max(0, Math.min(questions.length, next));
					cursor = 0;
					refresh();
				}

				function clearInlineValue(q: Question) {
					slot(q.id).note = "";
					if (activeInline?.q.id === q.id) activeInline.input.setValue("");
				}

				function confirmInline(q: Question, input: Input) {
					const text = input.getValue().trim();
					const s = slot(q.id);
					if (!text) {
						s.note = "";
						input.setValue("");
						if (!q.required) advance();
						else refresh();
						return;
					}
					s.note = text;
					input.setValue(text);
					if (!q.multiSelect) s.indices = []; // free text replaces a single choice
					advance();
				}

				function focusFreeRow() {
					const q = current();
					if (!q) return;
					cursor = q.options.length;
					refresh();
				}

				function confirmCurrent() {
					const q = current();
					if (!q) return;
					const rendered = renderedFor(q);
					const s = slot(q.id);

					if (rendered[cursor]?.free) {
						focusFreeRow();
						return;
					}

					if (q.multiSelect) {
						if (!s.indices.includes(cursor)) s.indices.push(cursor);
					} else {
						s.indices = [cursor];
						clearInlineValue(q); // picking a normal option replaces a single "Something else"
					}
					advance();
				}

				function toggleCurrent() {
					const q = current();
					if (!q) return;
					const rendered = renderedFor(q);
					const s = slot(q.id);

					if (rendered[cursor]?.free) {
						focusFreeRow();
						return;
					}
					const at = s.indices.indexOf(cursor);
					if (at >= 0) s.indices.splice(at, 1);
					else s.indices.push(cursor);
					refresh();
				}

				function advance() {
					if (questions.length === 1) {
						finish(false);
						return;
					}
					if (step < questions.length - 1) goTo(step + 1);
					else goTo(questions.length); // review
				}

				function back() {
					if (step === questions.length) {
						// From review, jump to what needs fixing: first question still
						// short of an answer, otherwise the first question.
						const idx = questions.findIndex((q) => q.required && !isAnswered(q));
						goTo(idx >= 0 ? idx : 0);
					} else if (step > 0) {
						goTo(step - 1);
					}
				}

				// -- input -----------------------------------------------------------

				function handleInput(data: string) {
					syncInlineFocus();

					// The row under the cursor is a text field: keys edit it directly.
					// Only navigation and submit are taken back by the panel.
					const inline = currentInline();
					if (inline) {
						const q = inline.q;
						const rendered = renderedFor(q);

						if (matchesKey(data, Key.escape)) {
							finish(true);
							return;
						}
						if (matchesKey(data, Key.up)) {
							cursor = Math.max(0, cursor - 1);
							refresh();
							return;
						}
						if (matchesKey(data, Key.down)) {
							cursor = Math.min(rendered.length - 1, cursor + 1);
							refresh();
							return;
						}
						if (questions.length > 1) {
							if (matchesKey(data, Key.tab)) {
								goTo(step + 1);
								return;
							}
							if (matchesKey(data, Key.shift(Key.tab))) {
								goTo(step - 1);
								return;
							}
						}
						if (matchesKey(data, Key.enter)) {
							confirmInline(q, inline.input);
							return;
						}

						// Digits, space, letters and j/k all go into the answer here.
						inline.input.handleInput(data);
						slot(q.id).note = inline.input.getValue();
						refresh();
						return;
					}

					if (matchesKey(data, Key.escape)) {
						finish(true);
						return;
					}
					if (matchesKey(data, Key.backspace)) {
						back();
						return;
					}

					if (onReview()) {
						if (matchesKey(data, Key.enter) && missingRequired().length === 0) finish(false);
						return;
					}

					const q = current();
					if (!q) return;
					const rendered = renderedFor(q);

					if (questions.length > 1) {
						if (matchesKey(data, Key.tab) || matchesKey(data, Key.right)) {
							goTo(step + 1);
							return;
						}
						if (matchesKey(data, Key.shift(Key.tab)) || matchesKey(data, Key.left)) {
							goTo(step - 1);
							return;
						}
					}

					if (matchesKey(data, Key.up) || data === "k") {
						cursor = Math.max(0, cursor - 1);
						refresh();
						return;
					}
					if (matchesKey(data, Key.down) || data === "j") {
						cursor = Math.min(rendered.length - 1, cursor + 1);
						refresh();
						return;
					}

					// Digit hotkeys: jump to and pick option 1-9.
					const DIGITS = ["1", "2", "3", "4", "5", "6", "7", "8", "9"] as const;
					type KeyIdArg = Parameters<typeof matchesKey>[1];
					const digit = DIGITS.findIndex((d) => data === d || matchesKey(data, d as KeyIdArg));
					if (digit >= 0 && digit < rendered.length) {
						cursor = digit;
						if (q.multiSelect) toggleCurrent();
						else confirmCurrent();
						return;
					}

					if (matchesKey(data, Key.space)) {
						if (q.multiSelect) toggleCurrent();
						else confirmCurrent();
						return;
					}

					if (matchesKey(data, Key.enter)) confirmCurrent();
				}

				// -- render ----------------------------------------------------------

				function render(width: number): string[] {
					if (cachedLines) return cachedLines;
					const out: string[] = [];
					const w = Math.max(1, width);

					const rule = (c: Parameters<typeof theme.fg>[0]) => out.push(theme.fg(c, "─".repeat(w)));

					function push(text: string) {
						out.push(...wrapTextWithAnsi(text, w));
					}

					function pushWith(prefix: string, text: string) {
						const pw = visibleWidth(prefix);
						if (pw >= w) {
							push(prefix + text);
							return;
						}
						const wrapped = wrapTextWithAnsi(text, w - pw);
						const cont = " ".repeat(pw);
						wrapped.forEach((line, i) => out.push(`${i === 0 ? prefix : cont}${line}`));
					}

					rule("accent");

					const counter = onReview() ? "review" : `${step + 1}/${questions.length}`;
					pushWith(" ", theme.fg("accent", theme.bold(title)) + theme.fg("dim", `  (${counter})`));
					rule("accent");

					if (questions.length > 1) {
						out.push("");
						const strip = questions
							.map((q, i) => {
								const satisfied = isAnswered(q);
								const active = i === step;
								const mark = satisfied ? "■" : "□";
								const body = ` ${mark} ${q.header} `;
								return active
									? theme.bg("selectedBg", theme.fg("text", body))
									: theme.fg(satisfied ? "success" : "muted", body);
							})
							.join(" ");
						pushWith(" ", strip);
					}

					if (params.note?.trim()) {
						out.push("");
						pushWith(" ", theme.fg("muted", params.note.trim()));
					}

					out.push("");

					// Review screen
					if (onReview()) {
						pushWith(" ", theme.fg("accent", theme.bold("Review")));
						out.push("");
						for (const q of questions) {
							const s = slot(q.id);
							const parts = [...s.indices].sort((a, b) => a - b).map((i) => `${i + 1}. ${q.options[i]?.label ?? "?"}`);
							if (s.note.trim()) parts.push(`"${s.note.trim()}"`);
							const answeredNow = parts.length > 0;
							pushWith(
								" ",
								`${theme.fg("muted", `${q.header}: `)}${theme.fg(
									answeredNow ? "text" : "dim",
									answeredNow ? parts.join(", ") : q.required ? "not answered" : "skipped",
								)}`,
							);
						}
						out.push("");
						const missing = missingRequired();
						if (missing.length === 0) {
							pushWith(" ", theme.fg("success", "Enter to submit"));
						} else {
							pushWith(
								" ",
								theme.fg(
									"warning",
									`Still required: ${missing.map((q) => q.header).join(", ")} (Backspace to edit)`,
								),
							);
						}
						out.push("");
						pushWith(" ", theme.fg("dim", "Enter submit • Backspace edit • Esc cancel"));
						rule("accent");
						cachedLines = out;
						return out;
					}

					// Question screen
					const q = current()!;
					const rendered = renderedFor(q);
					const s = slot(q.id);
					const multi = q.multiSelect;
					const isOpenEnded = q.options.length === 0;
					const inlineActive = currentInline() !== undefined;

					pushWith(
						" ",
						theme.fg("text", q.question) + (multi ? theme.fg("dim", "  (pick any)") : ""),
					);
					out.push("");

					/** The free row is one line: fixed marker/number, then the inline field. */
					const inlineRow = (prefix: string, lead: string, active: boolean): string => {
						const fixed = prefix + theme.fg(active ? "accent" : "text", lead);
						const avail = Math.max(0, w - visibleWidth(fixed));
						const input =
							active && activeInline?.q.id === q.id && activeInline.input.focused ? activeInline.input : undefined;
						if (input) return fixed + (input.render(avail)[0] ?? "");

						const value = s.note;
						if (value.trim()) return fixed + truncateToWidth(value, avail, "…");
						const placeholder = isOpenEnded ? "Type your answer…" : "Something else…";
						return fixed + theme.fg("dim", truncateToWidth(placeholder, avail, "…"));
					};

					if (isOpenEnded) {
						// No options to choose from: the answer line is the field itself.
						out.push(inlineRow(theme.fg("accent", " ❯ "), "", true));
					} else {
						rendered.forEach((opt, i) => {
							const active = i === cursor;

							if (opt.free) {
								const on = s.note.trim().length > 0;
								const marker = multi ? (on ? "[x]" : "[ ]") : on ? "(•)" : "( )";
								const prefix = active ? theme.fg("accent", " ❯ ") : "   ";
								out.push(inlineRow(prefix, `${marker} ${i + 1}. `, active));
								return;
							}

							const on = s.indices.includes(i);
							const marker = multi ? (on ? "[x]" : "[ ]") : on ? "(•)" : "( )";
							const prefix = active ? theme.fg("accent", " ❯ ") : "   ";
							const body = `${marker} ${i + 1}. ${opt.label}`;
							const badge = opt.recommended ? " " + theme.fg("success", "(Recommended)") : "";
							pushWith(prefix, theme.fg(active || (on && !active) ? "accent" : "text", body) + badge);
							if (opt.description) pushWith("       ", theme.fg("muted", opt.description));
						});
					}

					out.push("");
					if (inlineActive) {
						const hints = ["type answer"];
						if (!isOpenEnded) hints.push("↑↓ options");
						hints.push("Enter save");
						if (questions.length > 1) hints.push("Tab nav");
						hints.push("Esc cancel");
						pushWith(" ", theme.fg("dim", hints.join(" • ")));
					} else {
						const hints: string[] = [];
						hints.push("↑↓ move", "1-9 pick", multi ? "Space toggle" : "Enter pick");
						if (questions.length > 1) hints.push("Tab nav");
						hints.push("Esc cancel");
						pushWith(" ", theme.fg("dim", hints.join(" • ")));
					}

					rule("accent");
					cachedLines = out;
					return out;
				}

				return {
					get focused() {
						return focused;
					},
					set focused(value: boolean) {
						focused = value;
						syncInlineFocus();
						cachedLines = undefined; // cursor marker depends on focus
					},
					render,
					invalidate: () => {
						cachedLines = undefined;
					},
					handleInput,
				};
			}
		},

		renderCall(args, theme) {
			const qs = (args.questions as { header?: string }[] | undefined) ?? [];
			const headers = qs.map((q, i) => q.header || `Q${i + 1}`).join(", ");
			let text = theme.fg("toolTitle", theme.bold("ask_user "));
			text += theme.fg("muted", args.title ? String(args.title) : `${qs.length} question(s)`);
			if (headers) text += theme.fg("dim", `  ${headers}`);
			return new Text(text, 0, 0);
		},

		renderResult(result, _options, theme) {
			const details = result.details as InterviewResult | undefined;
			if (!details) {
				const t = result.content[0];
				return new Text(t?.type === "text" ? t.text : "", 0, 0);
			}
			if (details.cancelled) return new Text(theme.fg("warning", "cancelled"), 0, 0);
			const lines = details.answers.map((a) => {
				const body = a.labels.map((l, i) => (a.indices[i] ? `${a.indices[i]}. ${l}` : l)).join(", ");
				const note = a.freeText ? theme.fg("muted", ` + "${a.freeText}"`) : "";
				return `${theme.fg("success", "✓ ")}${theme.fg("accent", a.header)}: ${theme.fg("text", body)}${note}`;
			});
			return new Text(lines.join("\n"), 0, 0);
		},
	});
}