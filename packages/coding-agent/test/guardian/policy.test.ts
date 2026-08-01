import { describe, expect, it } from "bun:test";
import {
	GUARDIAN_POLICY_PLACEHOLDER,
	GUARDIAN_POLICY_TEMPLATE_TEXT,
	GUARDIAN_POLICY_TEXT,
	renderGuardianPolicyTemplate,
	renderGuardianSystemPrompt,
} from "../../src/guardian/policy";

/**
 * Pinned digests of `openai/codex` @ `4d1f66b`
 * `codex-rs/core/src/guardian/{policy,policy_template}.md`.
 *
 * The default reviewer model is justified by its tested pairing with exactly
 * this text, so drift here silently invalidates the reason the default exists.
 * A digest is the only assertion that catches a one-character edit.
 */
const PINNED_POLICY_SHA256 = "c2be313e18e1af6f1fce400db338cb9895d3f21cb9f5e31cccb36af02a8e36e6";
const PINNED_POLICY_TEMPLATE_SHA256 = "f41c5bd2900de074a75464fa0c5e73a64e528a9402b9f4b2d511db231becadd2";

function sha256(text: string): string {
	return new Bun.CryptoHasher("sha256").update(text).digest("hex");
}

describe("guardian policy assets", () => {
	it("matches the pinned upstream bytes", () => {
		expect(sha256(GUARDIAN_POLICY_TEXT)).toBe(PINNED_POLICY_SHA256);
		expect(sha256(GUARDIAN_POLICY_TEMPLATE_TEXT)).toBe(PINNED_POLICY_TEMPLATE_SHA256);
	});

	it("carries no omp-authored insertions", () => {
		// "Verbatim" is a claim the tests have to defend: a no-tools caveat, a
		// subagent note, or an omp comment spliced into either file would make it
		// false while still rendering fine.
		for (const asset of [GUARDIAN_POLICY_TEXT, GUARDIAN_POLICY_TEMPLATE_TEXT]) {
			expect(asset).not.toContain("oh-my-pi");
			expect(asset).not.toContain("subagent");
			expect(asset).not.toContain("guardian_verdict");
			// The no-tools reconciliation belongs in the user message; the policy's
			// Investigation Guidelines must survive untouched.
			expect(asset).not.toContain("no tools");
		}
	});

	it("declares exactly one substitution placeholder", () => {
		const occurrences = GUARDIAN_POLICY_TEMPLATE_TEXT.split(GUARDIAN_POLICY_PLACEHOLDER).length - 1;
		expect(occurrences).toBe(1);
		expect(GUARDIAN_POLICY_TEXT).not.toContain(GUARDIAN_POLICY_PLACEHOLDER);
	});
});

describe("renderGuardianPolicyTemplate", () => {
	it("substitutes the placeholder exactly once, in place", () => {
		const rendered = renderGuardianPolicyTemplate("before\n{{ tenant_policy_config }}\nafter", "POLICY");
		expect(rendered).toBe("before\nPOLICY\nafter");
	});

	it("does not re-expand a placeholder that arrives inside the policy body", () => {
		const rendered = renderGuardianPolicyTemplate(
			"head {{ tenant_policy_config }} tail",
			"body {{ tenant_policy_config }}",
		);
		expect(rendered).toBe("head body {{ tenant_policy_config }} tail");
	});

	it("rejects a template with no placeholder", () => {
		expect(() => renderGuardianPolicyTemplate("no placeholder here", "POLICY")).toThrow(
			/missing \{\{ tenant_policy_config \}\}/,
		);
	});

	it("rejects a template with more than one placeholder", () => {
		expect(() =>
			renderGuardianPolicyTemplate("{{ tenant_policy_config }} and {{ tenant_policy_config }}", "POLICY"),
		).toThrow(/more than one/);
	});
});

describe("renderGuardianSystemPrompt", () => {
	it("is the template with the policy substituted, and nothing else", () => {
		const prompt = renderGuardianSystemPrompt();
		expect(prompt).toBe(renderGuardianPolicyTemplate(GUARDIAN_POLICY_TEMPLATE_TEXT, GUARDIAN_POLICY_TEXT));
		expect(prompt).not.toContain(GUARDIAN_POLICY_PLACEHOLDER);
		expect(prompt).toContain(GUARDIAN_POLICY_TEXT);
		// Both halves survive: the template's outcome rules and the tenant policy.
		expect(prompt).toContain("# Outcome Policy");
		expect(prompt).toContain("## Environment Profile");
		expect(prompt.length).toBe(
			GUARDIAN_POLICY_TEMPLATE_TEXT.length - GUARDIAN_POLICY_PLACEHOLDER.length + GUARDIAN_POLICY_TEXT.length,
		);
	});

	it("renders once and reuses the result", () => {
		expect(renderGuardianSystemPrompt()).toBe(renderGuardianSystemPrompt());
	});
});
