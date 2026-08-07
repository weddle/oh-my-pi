/*
 * Source-guided adaptation of OpenAI Codex Guardian at commit 4d1f66b.
 * Copyright 2025 OpenAI.
 * Substantially modified and reimplemented in TypeScript for Oh My Pi.
 * SPDX-License-Identifier: Apache-2.0
 * See ../../NOTICE for provenance and the verbatim/adapted inventory.
 */

/**
 * The guardian system prompt is the exact vendored Codex policy pair — not a
 * summary, not an omp-authored adaptation. The default reviewer model is
 * justified by its tested pairing with *this* text, so any condensation would
 * invalidate the rationale for the default.
 *
 * Both files are byte-for-byte copies of `openai/codex` @ `4d1f66b`; see
 * `../prompts/guardian/NOTICE`. Harness-specific facts (installed inspection
 * capabilities, subagent provenance, truncation flags) belong in the variable
 * user message built by `./prompt`, never in these files.
 */
import guardianPolicy from "../prompts/guardian/policy.md" with { type: "text" };
import guardianPolicyTemplate from "../prompts/guardian/policy_template.md" with { type: "text" };

/** The template's sole substitution point (`policy_template.md:39`). */
export const GUARDIAN_POLICY_PLACEHOLDER = "{{ tenant_policy_config }}";

/** Verbatim `codex-rs/core/src/guardian/policy.md`. */
export const GUARDIAN_POLICY_TEXT: string = guardianPolicy;

/** Verbatim `codex-rs/core/src/guardian/policy_template.md`. */
export const GUARDIAN_POLICY_TEMPLATE_TEXT: string = guardianPolicyTemplate;

/**
 * Substitute the tenant policy into the template exactly once.
 *
 * Deliberately not `String.replace`: a policy body that happened to contain the
 * placeholder token would silently expand again, and a template that lost (or
 * grew) its placeholder would silently render wrong. Both are asserted here so
 * a drifted vendored asset fails loudly instead of shipping a mangled prompt.
 */
export function renderGuardianPolicyTemplate(template: string, policy: string): string {
	const start = template.indexOf(GUARDIAN_POLICY_PLACEHOLDER);
	if (start < 0) {
		throw new Error(`Guardian policy template is missing ${GUARDIAN_POLICY_PLACEHOLDER}`);
	}
	const end = start + GUARDIAN_POLICY_PLACEHOLDER.length;
	if (template.indexOf(GUARDIAN_POLICY_PLACEHOLDER, end) >= 0) {
		throw new Error(`Guardian policy template has more than one ${GUARDIAN_POLICY_PLACEHOLDER}`);
	}
	return `${template.slice(0, start)}${policy}${template.slice(end)}`;
}

let renderedSystemPrompt: string | undefined;

/**
 * The entire guardian system prompt. Rendered once per process: the inputs are
 * compile-time constants, and a review path should not re-splice 13 KB of
 * policy on every escalation.
 */
export function renderGuardianSystemPrompt(): string {
	renderedSystemPrompt ??= renderGuardianPolicyTemplate(GUARDIAN_POLICY_TEMPLATE_TEXT, GUARDIAN_POLICY_TEXT);
	return renderedSystemPrompt;
}
