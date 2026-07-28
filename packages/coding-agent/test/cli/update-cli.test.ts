import { afterEach, describe, expect, it, vi } from "bun:test";
import { GUARDIAN_CORE_UPDATE_DISABLED_MESSAGE, runUpdateCommand } from "../../src/cli/update-cli";

describe("runUpdateCommand Guardian fork guard", () => {
	afterEach(() => {
		vi.restoreAllMocks();
	});

	it.each([
		{ force: false, check: false },
		{ force: true, check: false },
		{ force: false, check: true },
	])("refuses core self-update without consulting upstream for %p", async opts => {
		const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
		const fetchSpy = vi.spyOn(globalThis, "fetch");
		const exitSpy = vi.spyOn(process, "exit").mockImplementation(code => {
			throw new Error(`process.exit(${code})`);
		});

		await expect(runUpdateCommand(opts)).rejects.toThrow("process.exit(1)");

		expect(fetchSpy).not.toHaveBeenCalled();
		expect(errorSpy).toHaveBeenCalledWith(expect.stringContaining(GUARDIAN_CORE_UPDATE_DISABLED_MESSAGE));
		expect(exitSpy).toHaveBeenCalledWith(1);
	});
});
