import { z } from "zod";

export const settingsDefinition = {
  accessAudience: {
    default: "",
    description: "Exact dedicated Access application audience. Never use a shared app AUD.",
    label: "Cloudflare application AUD",
    type: "string",
  },
  accessOAuthIssuer: {
    default: "",
    description:
      "Exact Managed OAuth server issuer from verified discovery, not the assertion issuer.",
    label: "Cloudflare OAuth discovery issuer",
    type: "string",
  },
  accessPermission: {
    default: "read",
    description:
      "read or read-control. All owner/app sessions share this local permission, not OAuth scopes.",
    label: "Cloudflare local app permission",
    type: "string",
  },
  authMode: {
    default: "bearer-jwt",
    description: "bearer-jwt or cloudflare-access. No credential fallback between modes.",
    label: "Authentication mode",
    type: "string",
  },
  controlEnabled: {
    default: false,
    description:
      "Require control permission as well as this switch. Agents can change files and incur costs.",
    label: "Enable remote control",
    type: "boolean",
  },
  issuer: {
    default: "",
    description:
      "Bearer mode: exact OpenID Connect issuer, including any trailing slash. Cloudflare mode: exact HTTPS Access team origin.",
    label: "Assertion signing issuer",
    type: "string",
  },
  owner: {
    default: "",
    description: "Exact signed sub claim. Removing it denies access immediately.",
    label: "Owner subject",
    type: "string",
  },
  port: {
    default: 38991,
    description: "Reload after a change. Never use BB's main port.",
    label: "Loopback port",
    type: "number",
  },
  publicOrigin: {
    default: "",
    description: "Existing tunnel hostname, without a path. Reload after a change.",
    label: "Public HTTPS origin",
    type: "string",
  },
  remoteEnabled: {
    default: false,
    description: "Disable closes the listener. Reload to enable it again.",
    label: "Enable remote reads",
    type: "boolean",
  },
} as const;

export const configSchema = z
  .strictObject({
    accessAudience: z.string().max(256).default(""),
    accessOAuthIssuer: z.string().max(2048).default(""),
    accessPermission: z.enum(["read", "read-control"]).default("read"),
    authMode: z.enum(["bearer-jwt", "cloudflare-access"]).default("bearer-jwt"),
    controlEnabled: z.boolean(),
    issuer: z.string().max(2048),
    owner: z
      .string()
      .min(1)
      .max(256)
      .refine((value) => value.trim() === value),
    port: z
      .number()
      .int()
      .min(1024)
      .max(65535)
      .refine((p) => p !== 38886),
    publicOrigin: z.string().max(2048),
    remoteEnabled: z.boolean(),
  })
  .superRefine((value, ctx) => {
    for (const field of ["publicOrigin", "issuer"] as const) {
      try {
        const url = new URL(value[field]);
        if (
          url.protocol !== "https:" ||
          url.username ||
          url.password ||
          url.search ||
          url.hash ||
          !url.hostname.includes(".") ||
          url.hostname === "localhost" ||
          (field === "publicOrigin" && value[field] !== url.origin) ||
          (field === "issuer" && value[field] !== url.href && value[field] !== url.origin)
        ) {
          throw new Error("URL is not valid for this configuration field");
        }
      } catch {
        ctx.addIssue({
          code: "custom",
          message: "Use a canonical public HTTPS URL.",
          path: [field],
        });
      }
    }
    if (value.authMode === "cloudflare-access") {
      if (!/^[A-Za-z0-9_-]{1,256}$/.test(value.accessAudience)) {
        ctx.addIssue({
          code: "custom",
          message: "Use the exact application AUD.",
          path: ["accessAudience"],
        });
      }
      try {
        const issuer = new URL(value.issuer);
        const oauth = new URL(value.accessOAuthIssuer);
        if (
          value.issuer !== issuer.origin ||
          oauth.protocol !== "https:" ||
          oauth.username ||
          oauth.password ||
          oauth.search ||
          oauth.hash ||
          !oauth.hostname.includes(".") ||
          (value.accessOAuthIssuer !== oauth.href && value.accessOAuthIssuer !== oauth.origin)
        ) {
          throw new Error("Access OAuth issuer must be a canonical HTTPS URL");
        }
      } catch {
        ctx.addIssue({
          code: "custom",
          message: "Use verified public HTTPS issuers; the signing issuer must be a team origin.",
          path: ["accessOAuthIssuer"],
        });
      }
    }
  });

export type Config = z.infer<typeof configSchema>;
export type Connection = Pick<Config, "publicOrigin" | "port">;
export const readConfig = function readConfig(raw: unknown): Config | null {
  if (
    raw !== null &&
    typeof raw === "object" &&
    (Object.getPrototypeOf(raw) === Object.prototype || Object.getPrototypeOf(raw) === null)
  ) {
    const settings = { ...raw };
    Reflect.deleteProperty(settings, "projects");
    raw = settings;
  }
  const parsed = configSchema.safeParse(raw);
  return parsed.success ? parsed.data : null;
};
