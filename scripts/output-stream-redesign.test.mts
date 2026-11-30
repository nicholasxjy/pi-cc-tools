process.env.FORCE_COLOR = "3";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { register } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { mock } from "node:test";

import "./ts-resolve-loader.mjs";
register("./ts-resolve-loader.mjs", import.meta.url);

const agentDir = mkdtempSync(join(tmpdir(), "output-stream-redesign-"));
const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
const previousCwd = process.cwd();
process.env.PI_CODING_AGENT_DIR = agentDir;
process.chdir(agentDir);

let now = Date.now();
mock.method(Date, "now", () => now);
function writeSettings(extra: Record<string, unknown> = {}) {
	writeFileSync(join(agentDir, "settings.json"), JSON.stringify({ terminalTheme: false, groupToolCalls: true, ...extra }));
	now += 6_000;
}
writeSettings();
test.beforeEach(() => writeSettings());

const { AssistantMessageComponent, ToolExecutionComponent, UserMessageComponent } = await import("@earendil-works/pi-coding-agent");
const { Container, Markdown, visibleWidth } = await import("@earendil-works/pi-tui");
const themes = await import("../node_modules/@earendil-works/pi-coding-agent/dist/modes/interactive/theme/theme.js");
const { contrastRatio, emphasizeRgb, softenSemanticRgb } = await import("../extensions/theme-colors.ts");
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
(await import("../extensions/index.ts")).default(fakePi as any);

test.after(() => {
	mock.restoreAll();
	process.chdir(previousCwd);
	if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
	else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
	rmSync(agentDir, { recursive: true, force: true });
});

const plain = (text: string) => text.replace(/\x1b\[[0-9;]*m|\x1b\][^\x07]*\x07/g, "").replace(/[\uE000\uE001]/g, "");
const ui = { requestRender() {} } as any;

function parseFirstRgbBefore(line: string, substr: string): { r: number; g: number; b: number } | null {
	const idx = line.indexOf(substr);
	const slice = idx >= 0 ? line.slice(0, idx) : line;
	const matches = [...slice.matchAll(/\x1b\[38;2;(\d+);(\d+);(\d+)m/g)];
	const last = matches.at(-1);
	return last ? { r: +last[1], g: +last[2], b: +last[3] } : null;
}

function luminance(c: { r: number; g: number; b: number }): number {
	return 0.2126 * c.r + 0.7152 * c.g + 0.0722 * c.b;
}

test("theme-colors helpers shift emphasis toward foreground and preserve semantic contrast", () => {
	const darkBg = { r: 22, g: 22, b: 22 };
	const darkFg = { r: 226, g: 224, b: 220 };
	const lightBg = { r: 250, g: 250, b: 248 };
	const lightFg = { r: 28, g: 30, b: 34 };

	const darkHover = emphasizeRgb({ r: 100, g: 100, b: 100 }, darkFg, 0.42);
	assert.ok(luminance(darkHover) > luminance({ r: 100, g: 100, b: 100 }), "dark hover brightens");

	const lightHover = emphasizeRgb({ r: 140, g: 140, b: 140 }, lightFg, 0.42);
	assert.ok(luminance(lightHover) < luminance({ r: 140, g: 140, b: 140 }), "light hover darkens");

	const softGreenDark = softenSemanticRgb({ r: 80, g: 220, b: 120 }, darkBg, 0.58, 3.0);
	assert.ok(contrastRatio(darkBg, softGreenDark) >= 3.0);
	assert.ok(contrastRatio(darkBg, softGreenDark) < contrastRatio(darkBg, { r: 80, g: 220, b: 120 }));

	const softGreenLight = softenSemanticRgb({ r: 30, g: 145, b: 70 }, lightBg, 0.62, 3.0);
	assert.ok(contrastRatio(lightBg, softGreenLight) >= 3.0);
});

for (const themeName of ["dark", "light"] as const) {
	test(`4-tier hierarchy and hover direction hold on ${themeName} mode`, () => {
		themes.setTheme(themeName, false);
		const surface = themeName === "light" ? { r: 250, g: 250, b: 248 } : { r: 22, g: 22, b: 22 };

		const chat = new Container();
		for (const [name, args, text] of [
			["read", { path: "a.ts" }, "line 1"],
			["bash", { command: "echo hi" }, "hi"],
		] as const) {
			const row = new ToolExecutionComponent(name, `${themeName}-${name}-${Math.random()}`, args, { showImages: false }, tools.get(name), ui, agentDir) as any;
			row.setArgsComplete();
			row.updateResult({ content: [{ type: "text", text }], isError: false }, false);
			chat.addChild(row);
		}
		const [group] = chat.children as any[];
		const collapsedLine = group.render(100).find((l: string) => plain(l).includes("Read 1 file"))!;
		const secondaryRgb = parseFirstRgbBefore(collapsedLine, "Read 1 file")!;
		const metaRgb = parseFirstRgbBefore(collapsedLine, "ctrl+o")!;

		group.setExpanded(true);
		const expandedLines = group.render(100);
		const branchLine = expandedLines.find((l: string) => plain(l).includes("├"))!;
		const hairlineRgb = parseFirstRgbBefore(branchLine, "├")!;

		const reply = new AssistantMessageComponent({
			role: "assistant",
			content: [{ type: "text", text: "Reply text" }],
			stopReason: "stop",
		} as any, true);
		const replyLine = reply.render(100).find((l: string) => plain(l).includes("●"))!;
		const emphasisRgb = parseFirstRgbBefore(replyLine, "●")!;

		const cHairline = contrastRatio(surface, hairlineRgb);
		const cMeta = contrastRatio(surface, metaRgb);
		const cSecondary = contrastRatio(surface, secondaryRgb);
		const cEmphasis = contrastRatio(surface, emphasisRgb);

		assert.ok(cHairline < cMeta, `${themeName}: hairline (${cHairline.toFixed(2)}) < meta (${cMeta.toFixed(2)})`);
		assert.ok(cMeta < cSecondary, `${themeName}: meta (${cMeta.toFixed(2)}) < secondary (${cSecondary.toFixed(2)})`);
		assert.ok(cSecondary < cEmphasis, `${themeName}: secondary (${cSecondary.toFixed(2)}) < emphasis (${cEmphasis.toFixed(2)})`);

		// Hover on collapsed/expanded group header shifts toward foreground in the right direction.
		const beforeHover = group.render(100);
		const headerIndex = beforeHover.findIndex((l: string) => plain(l).includes("Read 1 file"));
		group.handleMouse({ type: "move", button: "none", x: 5, y: headerIndex, width: 100, height: beforeHover.length });
		const afterHover = group.render(100);
		const beforeMeta = parseFirstRgbBefore(beforeHover[headerIndex], "ctrl+o")!;
		const afterMeta = parseFirstRgbBefore(afterHover[headerIndex], "ctrl+o")!;
		if (themeName === "dark") {
			assert.ok(luminance(afterMeta) > luminance(beforeMeta), "dark hover increases luminance");
		} else {
			assert.ok(luminance(afterMeta) < luminance(beforeMeta), "light hover decreases luminance");
		}
	});
}

test("output stream uses left code rail, • bullets, ∴ thought summary, and quiet settled tool sentence", () => {
	themes.setTheme("dark", false);
	const md = [
		"Intro paragraph.",
		"",
		"- first bullet",
		"- second bullet",
		"",
		"```ts",
		"const x = 1;",
		"```",
	].join("\n");
	const assistant = new AssistantMessageComponent({
		role: "assistant",
		content: [
			{ type: "thinking", thinking: "Short finished thought." },
			{ type: "text", text: md },
		],
		stopReason: "stop",
		_piClaudeStyleThinkingDurationMs: 2000,
	} as any, true);

	const rawLines = assistant.render(80);
	const plainLines = rawLines.map(plain);
	const joined = plainLines.join("\n");

	// Quiet ∴ summary without bright blue ●
	const thoughtRow = rawLines.find((l) => plain(l).includes("Thought for 2s"))!;
	assert.ok(thoughtRow, "collapsed thought row exists");
	assert.match(plain(thoughtRow), /^\s*∴ Thought for 2s/);
	assert.doesNotMatch(plain(thoughtRow), /●/);

	// List bullets use • instead of ◉
	assert.match(joined, /• first bullet/);
	assert.doesNotMatch(joined, /◉/);

	// Code block uses left rail + header, no rounded box corners or bottom rail
	assert.match(joined, /│ ts/);
	assert.match(joined, /│   const x = 1;/);
	assert.doesNotMatch(joined, /[╭╮╰╯]/);
	const headerRow = rawLines.find((l) => plain(l).includes("│ ts"))!;
	assert.ok(headerRow.includes("\x1b]8686;d\x07"), "language header marked drop-line for copy");
	const codeRow = rawLines.find((l) => plain(l).includes("const x = 1;"))!;
	assert.ok(codeRow.includes("\x1b]8686;s\x07"), "left rail marked copySkip");
	assert.ok(!plain(codeRow).trimEnd().endsWith("│"), "code row stays open on the right");

	// Narrow widths never overflow or throw
	for (const w of [0, 1, 2, 3, 4, 8, 12, 80]) {
		for (const line of assistant.render(w)) {
			assert.ok(visibleWidth(line) <= Math.max(1, w) || w === 0, `width ${w}: ${JSON.stringify(line)}`);
		}
	}

	// User prompt uses accent ❯
	const promptLines = new UserMessageComponent("Check the rail").render(80);
	const promptRow = promptLines.find((l) => plain(l).includes("❯"))!;
	assert.ok(promptRow.includes(themes.theme.getFgAnsi("accent")), "prompt marker uses theme accent");
});

test("live thinking uses a compact rolling window and restores full view when expanded or in full mode", async () => {
	themes.setTheme("dark", false);
	const setMode = (mode: string) => commands.get("cc-tools").handler(`thinking ${mode}`, { hasUI: false, ui: {} });
	await setMode("live");

	const longThinking = Array.from({ length: 120 }, (_, i) => `Reasoning step ${i + 1}.`).join("\n\n");
	const msg: any = { role: "assistant", stopReason: "pending", content: [{ type: "thinking", thinking: longThinking }] };
	const comp = new AssistantMessageComponent();
	comp.updateContent(msg, true);

	// Default rolling window caps visual height to at most 1 header + 6 body lines = 7 rows
	const defaultVisual = comp.render(100).map(plain);
	const defaultStart = defaultVisual.findIndex((l) => l.includes("Thinking:"));
	assert.ok(defaultStart >= 0);
	const defaultWindow = defaultVisual.slice(defaultStart);
	assert.ok(defaultWindow.length >= 2 && defaultWindow.length <= 7, `expected <= 7 visual rows, got ${defaultWindow.length}: ${JSON.stringify(defaultWindow)}`);
	assert.match(defaultWindow[0], /[⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏] Thinking: ··· \(\d+ earlier lines\)/);
	assert.match(defaultWindow.at(-1)!, /Reasoning step 120\./);

	// Override liveThinkingLines to 3 (max 1 header + 3 body lines = 4 rows)
	writeSettings({ liveThinkingLines: 3 });
	comp.invalidate();
	const customVisual = comp.render(100).map(plain);
	const customStart = customVisual.findIndex((l) => l.includes("Thinking:"));
	const customWindow = customVisual.slice(customStart);
	assert.ok(customWindow.length >= 2 && customWindow.length <= 4, `expected <= 4 visual rows, got ${customWindow.length}: ${JSON.stringify(customWindow)}`);
	assert.match(customWindow.at(-1)!, /Reasoning step 120\./);

	// Full mode disables window capping
	await setMode("full");
	comp.invalidate();
	const fullLines = comp.render(100).map(plain).filter((l) => l.trim().length > 0);
	assert.ok(fullLines.length > 50, "full mode renders complete thinking");
	assert.match(fullLines[0], /Thinking: Reasoning step 1\./);
	await setMode("live");
});

test("progressive streaming freezes completed blocks for O(delta) rendering and matches non-streaming output", (t) => {
	themes.setTheme("dark", false);
	const blocks = Array.from({ length: 24 }, (_, i) => (
		i % 5 === 2
			? `\`\`\`ts\nconst block${i} = ${i};\nexport { block${i} };\n\`\`\``
			: `Paragraph ${i}: implementing incremental block freezing for smooth streaming.`
	));
	const fullText = blocks.join("\n\n");

	// Stream across 60 chunks and spy on Markdown.prototype.render
	const mdRenderSpy = t.mock.method(Markdown.prototype, "render");
	const streamed = new AssistantMessageComponent();
	const msg: any = { role: "assistant", stopReason: "pending", content: [{ type: "text", text: "" }] };
	const totalChunks = 60;
	for (let c = 1; c <= totalChunks; c++) {
		const end = Math.floor((fullText.length * c) / totalChunks);
		msg.content[0].text = fullText.slice(0, end);
		streamed.updateContent(msg, true);
		streamed.render(100);
	}
	const renderCallsDuringStream = mdRenderSpy.mock.callCount();
	mdRenderSpy.mock.restore();

	// With 24 blocks + 5 code blocks across 60 chunks: naive O(N^2) would call Markdown.render ~60+ times
	// on the whole 24-block document (~1,440 block renders). Incremental freezing parses each frozen block
	// once at its closing boundary plus tail updates (~24 + ~60 <= 120 block renders).
	assert.ok(renderCallsDuringStream <= 130, `expected O(delta) Markdown renders, got ${renderCallsDuringStream}`);

	// Final streamed output matches a fresh non-streaming AssistantMessageComponent render byte-for-byte
	msg.stopReason = "stop";
	streamed.updateContent(msg, false);
	const fresh = new AssistantMessageComponent({
		role: "assistant",
		stopReason: "stop",
		content: [{ type: "text", text: fullText }],
	} as any, true);
	assert.deepEqual(streamed.render(100), fresh.render(100), "streamed output matches non-streaming output identically");

	// Unclosed fenced code block renders with left rail immediately and adds 0 height jump on close
	const codeStream = new AssistantMessageComponent();
	const codeMsg: any = { role: "assistant", stopReason: "pending", content: [{ type: "text", text: "```ts\nconst a = 1;\nconst b = 2;" }] };
	codeStream.updateContent(codeMsg, true);
	const unclosed = codeStream.render(80).map(plain).filter((l) => l.trim().length > 0);
	assert.match(unclosed.join("\n"), /│ ts/);
	assert.match(unclosed.join("\n"), /│   const a = 1;/);
	assert.match(unclosed.join("\n"), /│   const b = 2;/);

	codeMsg.content[0].text = "```ts\nconst a = 1;\nconst b = 2;\n```";
	codeStream.updateContent(codeMsg, true);
	const closed = codeStream.render(80).map(plain).filter((l) => l.trim().length > 0);
	assert.deepEqual(closed, unclosed, "closing fence produces zero visual line jump");
});
