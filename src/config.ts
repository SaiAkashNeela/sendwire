import { SendwireError } from "./errors";

export type ValidationMode = "strict" | "basic" | "off";

export interface ProjectPolicy {
	senderDomains: string[] | "*";
	validation: ValidationMode;
	ratePerMin: number;
}

/** `simple.limit` of RATE_LIMITER in wrangler.jsonc. The two must match. */
export const RATE_UNITS = 6000;

/** Email Service allows 25 MiB per message. The extra MiB covers the JSON around it. */
export const MAX_BODY_BYTES = 26 * 1024 * 1024;

const DEFAULTS: ProjectPolicy = { senderDomains: "*", validation: "strict", ratePerMin: 60 };

// "_" is excluded on purpose: "my-app" and "my_app" would share a secret name, so a
// caller could dodge the policy of one by signing as the other.
const PROJECT_NAME = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;

export const isProjectName = (name: unknown): name is string =>
	typeof name === "string" && name.length <= 64 && PROJECT_NAME.test(name);

export const secretName = (project: string) =>
	`SENDWIRE_KEY_${project.toUpperCase().replaceAll("-", "_")}`;

/**
 * Policy for a project: its PROJECTS entry on top of the defaults.
 * A malformed entry stops the send. Falling back to the defaults would turn a typo
 * in a restriction into no restriction.
 */
export function projectPolicy(projects: unknown, project: string): ProjectPolicy {
	const bad = (why: string) =>
		new SendwireError(500, "CONFIG_ERROR", "This project is misconfigured in sendwire.", { logReason: why });

	if (!isObject(projects)) throw bad("PROJECTS must be a JSON object");
	if (!Object.hasOwn(projects, project)) return DEFAULTS;

	const entry = projects[project];
	if (!isObject(entry)) throw bad("project entry must be an object");
	const unknownKey = Object.keys(entry).find((key) => !Object.hasOwn(DEFAULTS, key));
	if (unknownKey) throw bad(`unknown key ${unknownKey}`);

	const { senderDomains, validation, ratePerMin } = { ...DEFAULTS, ...entry } as Record<string, unknown>;
	if (
		senderDomains !== "*" &&
		!(Array.isArray(senderDomains) && senderDomains.every((d) => typeof d === "string" && d !== ""))
	) {
		throw bad('senderDomains must be "*" or a list of domains');
	}
	if (validation !== "strict" && validation !== "basic" && validation !== "off") {
		throw bad("validation must be strict, basic or off");
	}
	if (!Number.isInteger(ratePerMin) || (ratePerMin as number) < 1 || (ratePerMin as number) > RATE_UNITS) {
		throw bad(`ratePerMin must be a whole number from 1 to ${RATE_UNITS}`);
	}
	return { senderDomains: senderDomains as string[] | "*", validation, ratePerMin: ratePerMin as number };
}

/** True for a listed domain and for any subdomain of it. */
export function senderAllowed(domain: string, allowed: string[] | "*"): boolean {
	if (allowed === "*") return true;
	return allowed.some((entry) => {
		const base = entry.toLowerCase();
		return domain === base || domain.endsWith(`.${base}`);
	});
}

export const isObject = (value: unknown): value is Record<string, unknown> =>
	typeof value === "object" && value !== null && !Array.isArray(value);
