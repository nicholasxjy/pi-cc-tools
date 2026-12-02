process.env.FORCE_COLOR = "3";
process.env.COLORTERM = "truecolor";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { register } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { mock } from "node:test";

import "./ts-resolve-loader.mjs";
register("./ts-resolve-loader.mjs", import.meta.url);

const agentDir = mkdtempSync(join(tmpdir(), "ux-polish-agent-"));
const workDir = mkdtempSync(join(tmpdir(), "ux-polish-cwd-"));
const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
const previousCwd = process.cwd();
process.env.PI_CODING_AGENT_DIR = agentDir;
process.chdir(workDir);

let clockNow = Date.now();
mock.method(Date, "now", () => clockNow);
function writeSettings(extra: Record<string, unknown> = {}) {
	writeFileSync(join(agentDir, "settings.json"), JSON.stringify({ terminalTheme: false, groupToolCalls: true, ...extra }));
	clockNow += 6_000;
}
writeSettings();

const { AssistantMessageComponent, ToolExecutionComponent, UserMessageComponent } = await import("@earendil-works/pi-coding-agent");
const { Container, visibleWidth } = await import("@earendil-works/pi-tui");
const themes = await import("../node_modules/@earendil-works/pi-coding-agent/dist/modes/interactive/theme/theme.js");
const {
	capBgTintForContrast,
	contrastRatio,
	ensureContrastRgb,
} = await import("../extensions/theme-colors.ts");
themes.initTheme("dark", false);

const tools = new Map<string, any>();
const handlers = new Map<string, Array<(event: unknown, ctx: unknown) => unknown>>();
const commands = new Map<string, any>();
const fakePi = {
	registerTool: (tool: any) => tools.set(tool.name, tool),
	registerCommand: (name: string, command: any) => commands.set(name, command),
	registerShortcut() {},
	on: (event: string, handler: any) => handlers.set(event, [...(handlers.get(event) ?? []), handler]),
	getThinkingLevel: () => "off",
	getAllTools: () => [...tools.values()],
};
const extension = await import("../extensions/index.ts");
extension.default(fakePi as any);

const spinnerHandlers = new Map<string, Array<(event: unknown, ctx: unknown) => unknown>>();
(await import("../extensions/spinner.ts")).default({
	on: (event: string, handler: any) => spinnerHandlers.set(event, [...(spinnerHandlers.get(event) ?? []), handler]),
	registerCommand() {},
	registerShortcut() {},
	getThinkingLevel: () => "off",
} as any);

test.after(async () => {
	for (const fn of spinnerHandlers.get("session_shutdown") ?? []) await fn({}, {});
	mock.restoreAll();
	process.chdir(previousCwd);
	if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
	else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
	rmSync(agentDir, { recursive: true, force: true });
	rmSync(workDir, { recursive: true, force: true });
});

const plain = (text: string) =>
	text.replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, "").replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g, "").replace(/[\uE000\uE001]/g, "");
const ui = { requestRender() {} } as any;

function makeToolRow(name: string, args: any, text: string, options: { isError?: boolean; expanded?: boolean; details?: unknown } = {}) {
	const row = new ToolExecutionComponent(name, `${name}-${Math.random()}`, args, { showImages: false }, tools.get(name), ui, workDir) as any;
	row.setArgsComplete();
	if (options.expanded) row.setExpanded(true);
	row.updateResult({ content: [{ type: "text", text }], details: options.details, isError: options.isError === true }, false);
	return row;
}

async function settle(component: any, width = 100): Promise<string[]> {
	for (let previous = "", same = 0, i = 0; i < 400; i++) {
		const raw = component.render(width) as string[];
		const joined = raw.join("\n");
		same = joined === previous && !joined.includes("rendering") ? same + 1 : 0;
		if (same >= 3) return raw;
		previous = joined;
		await new Promise((done) => setTimeout(done, 10));
	}
	throw new Error("row never settled");
}

test.beforeEach(() => {
	writeSettings();
	themes.setTheme("dark", false);
});

test("built-in read, bash, grep, find, and ls show full expanded output (>10 lines) and a bottom collapse footer", () => {
	const lines45 = Array.from({ length: 45 }, (_, i) => `item-${i + 1}`).join("\n");

	for (const [name, args] of [
		["read", { path: "big.txt" }],
		["bash", { command: "seq 1 45" }],
		["grep", { pattern: "item" }],
		["find", { pattern: "*" }],
		["ls", { path: "." }],
	] as const) {
		const row = makeToolRow(name, args, lines45, { expanded: true });
		const rendered = row.render(100).map(plain);
		const joined = rendered.join("\n");
		assert.match(joined, /item-1\b/, `${name} shows first line`);
		assert.match(joined, /item-45\b/, `${name} shows 45th line instead of truncating at 8-10`);
		assert.match(joined, /▴ collapse/, `${name} includes bottom collapse footer`);
		if (name === "ls") {
			assert.ok(rendered.some((l: string) => /└\s+\S*\s*item-45/.test(l)), "ls uses bare └ connector");
			assert.ok(!rendered.some((l: string) => /[├└]──/.test(l)), "ls does not use double-arm ├──/└──");
		}
	}
});

test("status lines keep diff delta and warning colors while toning plain status text to dim", async () => {
	themes.setTheme("dark", false);
	writeFileSync(join(workDir, "sample.ts"), "const x = 1;\nconst y = 2;\n");
	const edit = new ToolExecutionComponent(
		"edit",
		"edit-tone",
		{ path: "sample.ts", edits: [{ oldText: "const y = 2;", newText: "const y = 3;" }] },
		{ showImages: false },
		tools.get("edit"),
		ui,
		workDir,
	) as any;
	edit.setArgsComplete();
	const settledEdit = await settle(edit, 100);
	const summaryLine = settledEdit.find((l) => plain(l).includes("+1 -1")) ?? "";
	assert.ok(summaryLine, "edit summary line present");
	assert.ok(summaryLine.includes(themes.theme.getFgAnsi("toolDiffAdded")) || /\x1b\[38;2;10[06];/.test(summaryLine), "keeps +1 color");
	assert.ok(summaryLine.includes(themes.theme.getFgAnsi("toolDiffRemoved")) || /\x1b\[38;2;2/.test(summaryLine), "keeps -1 color");

	const truncatedRead = makeToolRow("read", { path: "big.txt" }, "a\nb\nc", {
		details: { truncation: { truncated: true } },
	});
	const readLines = truncatedRead.render(100);
	const readStatus = readLines.find((l: string) => plain(l).includes("3 lines loaded")) ?? "";
	assert.ok(readStatus.includes(`${themes.theme.getFgAnsi("warning")} (truncated)`), "preserves warning color");
	assert.ok(readStatus.includes(`${themes.theme.getFgAnsi("dim")}3 lines loaded`), "tones line count to dim");
});

test("code blocks soft-wrap with copySkip rails and markdown links keep styling without OSC 8", () => {
	themes.setTheme("dark", false);
	const longIdent = "superLongIdentifierPart".repeat(4);
	const md = [
		"Check [the docs](https://example.test/guide) for details.",
		"",
		"```ts",
		`const v = "${longIdent}";`,
		"```",
	].join("\n");
	const assistant = new AssistantMessageComponent({
		role: "assistant",
		content: [{ type: "text", text: md }],
		stopReason: "stop",
	} as any, true);

	const raw50 = assistant.render(50);
	const tsHeaderIdx = raw50.findIndex((l: string) => plain(l).includes("│ ts"));
	assert.ok(tsHeaderIdx >= 0, "code rail header present");
	const codeRows = raw50.slice(tsHeaderIdx + 1).filter((l: string) => /^\s*│/.test(plain(l)));
	assert.ok(codeRows.length >= 3, `expected code block to wrap across >= 3 rows, got ${codeRows.length}`);
	const unwrappedCode = codeRows.map((row: string) => plain(row).replace(/^\s*│\s*/, "").trimEnd()).join("");
	assert.ok(unwrappedCode.includes(longIdent), `wrapped code preserves full identifier: ${unwrappedCode}`);
	for (const row of codeRows) {
		assert.ok(row.includes("\x1b]8686;s\x07"), "every wrapped code row marks its left rail copySkip");
		assert.match(plain(row), /^\s*│\s+/, "every wrapped code row keeps its left rail");
	}

	const linkLine = raw50.find((l: string) => plain(l).includes("the docs")) ?? "";
	assert.ok(!linkLine.includes("\x1b]8;"), "OSC 8 sequences stripped for safe copying");
	assert.ok(linkLine.includes(themes.theme.getFgAnsi("mdLink")) || linkLine.includes("\x1b[4m"), "link color/underline preserved");

	for (const w of [0, 1, 2, 4, 8, 24, 80]) {
		for (const line of assistant.render(w)) {
			assert.ok(visibleWidth(line) <= Math.max(1, w) || w === 0, `width ${w} overflowed: ${JSON.stringify(line)}`);
		}
	}
});

test("collapsed tool groups surface failed items, parallel count, and consistent top spacer; expanded groups support per-item click/hover", () => {
	themes.setTheme("dark", false);
	const chat = new Container();

	const ok1 = makeToolRow("read", { path: "a.ts" }, "one");
	const fail1 = makeToolRow("bash", { command: "npm test" }, "Assertion failed\n\nCommand exited with code 2", { isError: true });
	const fail2 = makeToolRow("read", { path: "missing.ts" }, "ENOENT: no such file", { isError: true });
	const fail3 = makeToolRow("grep", { pattern: "foo" }, "rg: bad pattern", { isError: true });
	chat.addChild(ok1);
	chat.addChild(fail1);
	chat.addChild(fail2);
	chat.addChild(fail3);

	const [group] = chat.children as any[];
	const collapsedPlain = group.render(100).map(plain).filter((l: string) => l.trim());
	assert.match(collapsedPlain[0], /· 3 failed/);
	assert.ok(collapsedPlain.some((l: string) => /Bash.*Exit 2: Assertion failed/.test(l)), "surfaces 1st failed item + exit snippet");
	assert.ok(collapsedPlain.some((l: string) => /Read.*ENOENT: no such file/.test(l)), "surfaces 2nd failed item");
	assert.ok(collapsedPlain.some((l: string) => /\+1 more failed/.test(l)), "caps at 2 failed items + remainder count");

	// collapseToSingleRow includes top blank spacer just like multi-tool groups.
	const sameFileChat = new Container();
	sameFileChat.addChild(makeToolRow("read", { path: "a.ts", offset: 1, limit: 10 }, "1"));
	sameFileChat.addChild(makeToolRow("read", { path: "a.ts", offset: 11, limit: 10 }, "2"));
	const [singleGroup] = sameFileChat.children as any[];
	const singleRaw = singleGroup.render(80);
	assert.equal(plain(singleRaw[0]).trim(), "", "single-row collapsed group keeps leading blank spacer");

	// Parallel running group shows (+N more).
	for (const fn of handlers.get("agent_start") ?? []) fn({}, { ui: {}, hasUI: false });
	try {
		const liveChat = new Container();
		const r1 = new ToolExecutionComponent("read", "live-1", { path: "x.ts" }, { showImages: false }, tools.get("read"), ui, workDir) as any;
		r1.setArgsComplete();
		r1.markExecutionStarted();
		const r2 = new ToolExecutionComponent("read", "live-2", { path: "y.ts" }, { showImages: false }, tools.get("read"), ui, workDir) as any;
		r2.setArgsComplete();
		r2.markExecutionStarted();
		liveChat.addChild(r1);
		liveChat.addChild(r2);
		const [liveGroup] = liveChat.children as any[];
		const livePlain = liveGroup.render(100).map(plain).join("\n");
		assert.match(livePlain, /\(\+1 more\)/, "parallel running group surfaces (+1 more)");
	} finally {
		for (const fn of handlers.get("agent_end") ?? []) fn({}, { ui: {}, hasUI: false });
	}

	// Hovering a child row in an expanded group brightens that child line (not the header).
	group.expanded = true;
	const beforeLines = group.render(100);
	const childY = beforeLines.findIndex((l: string) => plain(l).includes("Bash"));
	assert.ok(childY > 1);
	group.handleMouse({ type: "move", button: "none", x: 10, y: childY, width: 100, height: beforeLines.length });
	const afterLines = group.render(100);
	assert.notEqual(afterLines[childY], beforeLines[childY], "hovered child line brightened");
	assert.equal(afterLines[1], beforeLines[1], "group header stayed unbrightened when hovering a child row");
});

test("adaptive icons, contrast helpers, and user message band maintain legibility on dark and light themes", () => {
	const darkBg = { r: 22, g: 22, b: 22 };
	const darkFg = { r: 226, g: 224, b: 220 };
	const lightBg = { r: 250, g: 250, b: 248 };
	const lightFg = { r: 28, g: 30, b: 34 };

	const jsYellow = { r: 241, g: 224, b: 90 };
	const adjustedJsLight = ensureContrastRgb(jsYellow, lightBg, lightFg, 3.5);
	assert.ok(contrastRatio(lightBg, adjustedJsLight) >= 3.49, "light icon contrast meets 3.5:1");
	const adjustedJsDark = ensureContrastRgb(jsYellow, darkBg, darkFg, 3.5);
	assert.deepEqual(adjustedJsDark, jsYellow, "already-contrasting dark icon stays vibrant");

	const cappedWordBg = capBgTintForContrast(lightBg, { r: 30, g: 200, b: 90 }, 0.85, lightFg, 4.5);
	assert.ok(contrastRatio(cappedWordBg, lightFg) >= 4.49, "word-diff highlight preserves text legibility");

	// Adaptive file icons in find output meet >= 3.5:1 on light theme.
	themes.setTheme("light", false);
	const findRow = makeToolRow("find", { pattern: "*" }, "app.js\ndata.json\nquery.sql", { expanded: true });
	const findRaw = findRow.render(100);
	for (const file of ["app.js", "data.json", "query.sql"]) {
		const line = findRaw.find((l: string) => plain(l).includes(file)) ?? "";
		const m = /\x1b\[38;2;(\d+);(\d+);(\d+)m[^\x1b]+\x1b\[39m\s+/.exec(line);
		assert.ok(m, `adaptive RGB icon rendered for ${file}: ${JSON.stringify(line)}`);
		const ratio = contrastRatio({ r: +m[1], g: +m[2], b: +m[3] }, lightBg);
		assert.ok(ratio >= 3.45, `${file} icon contrast on light >= 3.5, got ${ratio.toFixed(2)}`);
	}

	// UserMessageComponent synthesizes a subtle background band even when userMessageBg matches terminal bg.
	const origGetBg = themes.theme.colors?.userMessageBg;
	try {
		if (themes.theme.colors) themes.theme.colors.userMessageBg = { kind: "rgb", r: 250, g: 250, b: 248 };
		const promptLines = new UserMessageComponent("Check landmark band").render(60);
		assert.ok(promptLines.some((l: string) => /\x1b\[48;2;\d+;\d+;\d+m/.test(l)), "synthesizes subtle band when theme userMessageBg has no contrast");
	} finally {
		if (themes.theme.colors && origGetBg !== undefined) themes.theme.colors.userMessageBg = origGetBg;
	}
});

test("diff context lines drop D_DIM and outlines mode avoids double horizontal rules", async () => {
	themes.setTheme("dark", false);
	writeSettings({ toolBackground: "outlines" });
	writeFileSync(join(workDir, "outline-diff.ts"), "const a = 1;\nconst b = 2;\nconst c = 3;\n");
	const row = new ToolExecutionComponent(
		"edit",
		"edit-outline",
		{ path: "outline-diff.ts", edits: [{ oldText: "const b = 2;", newText: "const b = 20;" }] },
		{ showImages: false },
		tools.get("edit"),
		ui,
		workDir,
	) as any;
	row.setArgsComplete();
	const settled = await settle(row, 100);
	const ruleRows = settled.filter((l) => /^─{20,}$/.test(plain(l).trim()));
	assert.equal(ruleRows.length, 2, `outlines should draw exactly 1 top + 1 bottom rule (got ${ruleRows.length})`);
	const ctxRow = settled.find((l) => plain(l).includes("const a = 1;")) ?? "";
	assert.ok(!ctxRow.includes("\x1b[2m"), "context lines do not stack \\x1b[2m dim");
});

test("P2: truncatePathMiddle, streaming-args idle indicator, spinner turn_end, and math light-rail", async () => {
	assert.equal(extension.truncatePathMiddle("src/short.ts", 40), "src/short.ts");
	const clipped = extension.truncatePathMiddle("packages/web-app/src/components/features/auth/dialogs/LoginForm.tsx", 40);
	assert.ok(clipped.startsWith("packages/…/"), clipped);
	assert.ok(clipped.endsWith("/LoginForm.tsx"), clipped);
	assert.ok(visibleWidth(clipped) <= 40);

	// Streaming-args idle indicator shows only during live agent run before execution starts.
	for (const fn of handlers.get("agent_start") ?? []) fn({}, { ui: {}, hasUI: false });
	try {
		const idleWrite = new ToolExecutionComponent(
			"write",
			"write-idle",
			{ path: "new.ts", content: "line 1\nline 2\nline 3" },
			{ showImages: false },
			tools.get("write"),
			ui,
			workDir,
		) as any;
		const header = plain(idleWrite.render(100).find((l: string) => plain(l).includes("Create")) ?? "");
		assert.match(header, /· writing 3 lines…/, "live streaming write args show line progress");

		const idleRead = new ToolExecutionComponent(
			"read",
			"read-idle",
			{ path: "a.ts" },
			{ showImages: false },
			tools.get("read"),
			ui,
			workDir,
		) as any;
		assert.match(plain(idleRead.render(100).join("\n")), /· writing args…/);
	} finally {
		for (const fn of handlers.get("agent_end") ?? []) fn({}, { ui: {}, hasUI: false });
	}

	// Replayed partial row outside active agent run never shows writing args.
	const replayRow = new ToolExecutionComponent("read", "read-replay", { path: "a.ts" }, { showImages: false }, tools.get("read"), ui, workDir) as any;
	assert.doesNotMatch(plain(replayRow.render(100).join("\n")), /writing args/);

	// Spinner clears working message on turn_end without emitting duplicate Turn took.
	const workingCalls: Array<string | undefined> = [];
	const sCtx = {
		hasUI: true,
		cwd: workDir,
		ui: {
			theme: themes.theme,
			setWorkingMessage: (msg?: string) => workingCalls.push(msg),
			notify() {},
		},
	};
	for (const fn of spinnerHandlers.get("agent_start") ?? []) await fn({}, sCtx);
	for (const fn of spinnerHandlers.get("turn_start") ?? []) await fn({}, sCtx);
	for (const fn of spinnerHandlers.get("turn_end") ?? []) await fn({}, sCtx);
	for (const fn of spinnerHandlers.get("agent_end") ?? []) await fn({ messages: [] }, sCtx);
	assert.equal(workingCalls.at(-1), undefined, "turn_end/agent_end restores default working message");
	assert.ok(!workingCalls.some((m) => typeof m === "string" && m.includes("Turn took")), "no duplicate Turn took in working bar");

	// Math block uses copySkip left hairline rail without bold.
	const mathMsg = new AssistantMessageComponent({
		role: "assistant",
		content: [{ type: "text", text: "Equation:\n\n$$\nE = mc^2\n$$\n" }],
		stopReason: "stop",
	} as any, true);
	const mathRaw = mathMsg.render(60);
	const mathRow = mathRaw.find((l: string) => plain(l).includes("E = mc^2")) ?? "";
	assert.match(plain(mathRow), /│\s+E = mc\^2/);
	assert.ok(mathRow.includes("\x1b]8686;s\x07"), "math rail is marked copySkip");
	assert.ok(!mathRow.includes("\x1b[1m"), "math block renders without heavy bold");
});
