import { Command } from "@oh-my-pi/pi-utils/cli";
import apacheLicense from "../../LICENSE-APACHE" with { type: "text" };
import mitLicense from "../../LICENSE-MIT" with { type: "text" };
import notice from "../../NOTICE" with { type: "text" };

const PREAMBLE = "Oh My Pi Guardian fork\nSPDX-License-Identifier: MIT AND Apache-2.0\n\nNOTICE\n\n";

export default class Licenses extends Command {
	static description = "Print license terms and third-party attribution notices";
	static aliases = ["license"];

	async run(): Promise<void> {
		process.stdout.write(PREAMBLE);
		process.stdout.write(notice);
		process.stdout.write("\nMIT License\n\n");
		process.stdout.write(mitLicense);
		process.stdout.write("\nApache License 2.0\n\n");
		process.stdout.write(apacheLicense);
	}
}
