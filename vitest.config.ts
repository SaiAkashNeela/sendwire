import { cloudflareTest } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";

export default defineConfig({
	plugins: [
		cloudflareTest({
			remoteBindings: false,
			wrangler: { configPath: "./wrangler.jsonc" },
			miniflare: {
				// Values here win over wrangler.jsonc and any local .dev.vars.
				bindings: {
					SENDWIRE_KEY_MY_APP: "test-key-my-app",
					SENDWIRE_KEY_BILLING_SERVICE: "test-key-billing-service",
					SENDWIRE_KEY_EMPTY: "",
					PROJECTS: {
						"billing-service": { senderDomains: ["mail.example.com"], validation: "off" },
						"basic-app": { validation: "basic" },
						"off-app": { validation: "off" },
						"slow-app": { validation: "off", ratePerMin: 5 },
						"typo-app": { senderDomain: ["mail.example.com"] },
					},
				},
			},
		}),
	],
});
