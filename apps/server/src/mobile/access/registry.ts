import { PAGE_ROLES, atLeast, mobileStepUpActionClass } from "@nibloft/shared";
import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { accountAdminCompatibility, type AccountAdminPolicy } from "../parity/account-admin/inventory.js";
import { consumeOperatorApproval, isOperatorRequest } from "../parity/account-admin/operator.js";
import { contentAdminCompatibility } from "../parity/content-admin/inventory.js";
import { featureCompatibility } from "../parity/features/inventory.js";
import { spaceAdminCompatibility } from "../parity/space-admin/inventory.js";
import { sharingCompatibility } from "../parity/sharing/inventory.js";
import { mobileActionBrowserRoutes, mobileOperationHandler, mobileOperations, type MobileOperation } from "./operations.js";

const method = z.enum(["GET", "HEAD", "OPTIONS", "POST", "PUT", "PATCH", "DELETE"]);
const methods = z.array(method).min(1).readonly();
const legacyRoute = z.strictObject({ method, route: z.string().startsWith("/api/") });
const pageRole = z.enum(PAGE_ROLES);
const name = z.string().regex(/^[A-Za-z0-9_]+$/);
const shared = {
  credentials: z.literal("device"),
  methods,
  guests: z.union([z.literal(false), legacyRoute]),
  nonResourceParams: z.record(name, z.enum(["cursor", "format", "timer"])).optional(),
};
const operation = z.enum(Object.keys(mobileOperations) as MobileOperation[]);
const pageState = {
  minimum: pageRole,
  param: name,
  spaceParam: name.optional(),
  trash: z.enum(["allow", "report"]).optional(),
  lock: z.enum(["page", "none"]).optional(),
  operation: operation.optional(),
};
const deviceScope = z.discriminatedUnion("kind", [
  z.strictObject({ ...shared, kind: z.literal("instance"), minimum: z.literal("viewer") }),
  z.strictObject({
    ...shared,
    kind: z.literal("account"),
    minimum: z.enum(["viewer", "editor", "full"]),
    stepUp: mobileStepUpActionClass.optional(),
    target: z.union([
      z.literal("self"),
      z.strictObject({ userParam: name }),
      z.strictObject({ deviceParam: name }),
      z.strictObject({ browserSessionParam: name }),
    ]),
  }),
  z.strictObject({ ...shared, kind: z.literal("team"), minimum: z.literal("viewer"), param: name, guests: z.literal(false) }),
  z.strictObject({ ...shared, kind: z.literal("space"), minimum: z.enum([...PAGE_ROLES, "owner"]), param: name }),
  z.strictObject({ ...shared, ...pageState, kind: z.enum(["page", "database"]) }),
  z.strictObject({ ...shared, ...pageState, kind: z.literal("surface"), scopeParam: name.optional() }),
  z.strictObject({ ...shared, ...pageState, kind: z.literal("row"), databaseParam: name.optional() }),
  z.strictObject({ ...shared, ...pageState, kind: z.literal("file"), pageParam: name.optional() }),
  z.strictObject({ ...shared, ...pageState, kind: z.literal("annotation"), pageParam: name.optional(), annotationParam: name.optional() }),
]);
const publicScope = z.strictObject({ credentials: z.literal("public"), methods });
const mobileScope = z.union([publicScope, deviceScope]);

export type DeviceRouteScope = z.infer<typeof deviceScope>;
export type MobileRouteScope = z.infer<typeof mobileScope>;
export type RegisteredMobileScope = MobileRouteScope | {
  credentials: "legacy";
  device?: DeviceRouteScope;
  accountAdmin?: AccountAdminPolicy;
  ignoreDeviceBearer?: true;
};

export const mobileRouteKey = (method: string, url: string) => `${method} ${url}`;
export const inMobileApi = (url: string) => url === "/api/mobile" || url.startsWith("/api/mobile/");
export const mobileWriteMethod = (method: string) => method === "POST" || method === "PUT" || method === "PATCH" || method === "DELETE";

const discovery = "/api/mobile/discovery";
const sessions = "/api/mobile/v1/sessions";
const self = {
  credentials: "device",
  kind: "account",
  target: "self",
  minimum: "viewer",
  methods: ["GET"],
  guests: { method: "GET", route: "/api/auth/me" },
} as const;
// S02 browser handlers keep their original authentication and ownership checks. Only these exact routes can share admission.
const compatibility = new Map<string, RegisteredMobileScope>([
  ...sharingCompatibility,
  ...spaceAdminCompatibility,
  ...contentAdminCompatibility,
  ...accountAdminCompatibility,
  ...featureCompatibility,
  ["POST /api/mobile/v1/account/step-up/browser", { credentials: "legacy" }],
  [
    "GET /api/capabilities",
    {
      credentials: "legacy",
      device: { credentials: "device", methods: ["GET"], kind: "instance", minimum: "viewer", guests: { method: "GET", route: "/api/capabilities" } },
    },
  ],
  [`GET ${sessions}`, { credentials: "legacy", device: self }],
  [`GET ${sessions}/current`, { credentials: "legacy", device: self }],
  [`HEAD ${sessions}`, { credentials: "legacy" }],
  [`HEAD ${sessions}/current`, { credentials: "legacy" }],
  [`POST ${sessions}/authorize`, { credentials: "legacy" }],
  // Password sign-in authenticates by its body only. Its handler ignores cookies and refuses any Origin.
  [`POST ${sessions}/password`, { credentials: "legacy" }],
  [`POST ${sessions}/password/two-factor`, { credentials: "legacy" }],
  [
    `DELETE ${sessions}/:id`,
    {
      credentials: "legacy",
      device: { ...self, methods: ["DELETE"], minimum: "full", target: { deviceParam: "id" }, guests: { method: "DELETE", route: "/api/auth/me" } },
      accountAdmin: { stepUp: "account-security", exceptSelfDevice: true },
    },
  ],
]);

// Parse the supported Fastify parameter forms. Skip escaped colons and nested regex groups.
function urlParameters(url: string, invalid: (reason: string) => never) {
  const parameters = new Set<string>();
  for (let i = 0; i < url.length; i++) {
    if (url[i] === "*") invalid("wildcard parameters cannot be scoped");
    if (url[i] !== ":") continue;
    if (url[i + 1] === ":") {
      i++;
      continue;
    }
    const match = /^(\w+)(?=[/.?(-]|$)/.exec(url.slice(i + 1));
    if (!match) return invalid("unsupported URL parameter");
    const param = match[1]!;
    if (parameters.has(param)) invalid(`duplicate URL parameter ${param}`);
    parameters.add(param);
    i += param.length;
    if (url[i + 1] !== "(") continue;
    let depth = 1;
    let characterClass = false;
    for (i += 2; i < url.length; i++) {
      const character = url[i];
      if (character === "\\") i++;
      else if (character === "[") characterClass = true;
      else if (character === "]") characterClass = false;
      else if (!characterClass && character === "(") depth++;
      else if (!characterClass && character === ")" && --depth === 0) break;
    }
    if (depth !== 0) invalid("unterminated URL parameter pattern");
  }
  return parameters;
}

/** Custom guest-enabled resource handlers need a browser-versus-device guest parity test for their route. */
export function validateMobileScope(url: string, input: unknown): MobileRouteScope {
  const invalid = (reason: string): never => {
    throw new Error(`Invalid mobile scope for ${url}: ${reason}`);
  };
  const parsed = mobileScope.safeParse(input);
  if (!parsed.success) return invalid(parsed.error.issues.map((issue) => issue.message).join(", "));
  const scope = parsed.data;
  if (new Set(scope.methods).size !== scope.methods.length) invalid("duplicate methods");
  if (scope.credentials === "device" && scope.kind === "account" && scope.stepUp && !scope.methods.every(mobileWriteMethod)) {
    invalid("step-up applies to writes");
  }
  if (scope.credentials === "public") {
    if (url !== discovery || scope.methods.some((method) => method !== "GET" && method !== "HEAD")) invalid("only discovery can be public");
    return scope;
  }
  if (scope.guests) {
    if (scope.kind === "instance" || scope.kind === "space") invalid("custom instance and space scopes must set guests: false");
    if (inMobileApi(scope.guests.route)) invalid("guest policy must name a browser API route");
    const guestMethod = scope.guests.method;
    if (scope.methods.some((method) => method !== guestMethod)) invalid("guest policy must match the declared HTTP method");
  }

  const parameters = urlParameters(url, invalid);
  const bound = new Set<string>();
  const bind = (param: string | undefined) => {
    if (param === undefined) return;
    if (!parameters.has(param)) invalid(`parameter ${param} is missing from the URL`);
    if (bound.has(param)) invalid(`parameter ${param} is bound more than once`);
    bound.add(param);
  };
  if ("param" in scope) bind(scope.param);
  if ("spaceParam" in scope) bind(scope.spaceParam);
  if ("pageParam" in scope) bind(scope.pageParam);
  if (scope.kind === "row") bind(scope.databaseParam);
  if (scope.kind === "surface") bind(scope.scopeParam);
  if (scope.kind === "annotation") bind(scope.annotationParam);
  if (scope.kind === "account" && scope.target !== "self") {
    const { target } = scope;
    bind("userParam" in target ? target.userParam : "deviceParam" in target ? target.deviceParam : target.browserSessionParam);
  }
  for (const [param, owner] of Object.entries(scope.nonResourceParams ?? {})) {
    if (owner === "timer" && (scope.kind !== "account" || scope.target !== "self" || !/^\/api\/mobile\/v1\/personal\/timer\//.test(url))) {
      invalid("Timer resource keys must use the authenticated Timer account handlers");
    }
    bind(param);
  }
  for (const param of parameters) if (!bound.has(param)) invalid(`parameter ${param} is unbound`);

  if ("trash" in scope && scope.trash && scope.minimum !== "full") invalid("trash access requires minimum: full");

  const exceptional = "operation" in scope && scope.operation ? mobileOperations[scope.operation] : undefined;
  if (exceptional) {
    if (scope.methods.length !== 1 || scope.methods[0] !== exceptional.method || !exceptional.kinds.some((kind) => kind === scope.kind)) {
      invalid("operation does not match the resource kind and HTTP method");
    }
    if (scope.minimum === "owner" || !atLeast(scope.minimum, exceptional.minimum)) invalid("operation requires its browser permission level");
    if ("requires" in exceptional && (scope.kind !== "annotation" || !scope.annotationParam)) {
      invalid(`operation requires ${exceptional.requires}`);
    }
    if (("lock" in scope && scope.lock !== undefined) || ("trash" in scope && scope.trash !== undefined))
      invalid("the operation sets its own lifecycle policy");
    if (scope.guests && scope.guests.route !== exceptional.browser) invalid("guest policy must match the operation's browser route");
  } else if (scope.methods.some(mobileWriteMethod)) {
    if (scope.minimum !== "owner" && !atLeast(scope.minimum, "editor")) invalid("writes require edit access or a supported operation");
    if ("lock" in scope && scope.lock === "none") invalid("writes require a page lock check or a supported operation");
  }
  return scope;
}

function deepFreeze<T>(value: T): T {
  if (value && typeof value === "object") {
    for (const child of Object.values(value)) deepFreeze(child);
    Object.freeze(value);
  }
  return value;
}

function readOnlyScopes(scopes: Map<string, RegisteredMobileScope>): ReadonlyMap<string, RegisteredMobileScope> {
  const view: ReadonlyMap<string, RegisteredMobileScope> = {
    get size() {
      return scopes.size;
    },
    get: scopes.get.bind(scopes),
    has: scopes.has.bind(scopes),
    entries: scopes.entries.bind(scopes),
    keys: scopes.keys.bind(scopes),
    values: scopes.values.bind(scopes),
    forEach: (callback, thisArg) => scopes.forEach((value, key) => callback.call(thisArg, value, key, view)),
    [Symbol.iterator]: scopes[Symbol.iterator].bind(scopes),
  };
  return Object.freeze(view);
}

/** Collect declarations against Fastify's matched method and path, including generated HEAD routes. */
export function registerMobileScopeRegistry(app: FastifyInstance) {
  const scopes = new Map<string, RegisteredMobileScope>();
  const routes = new Set<string>();
  const declared = new Map<string, Set<string>>();
  let started = false;
  const view = readOnlyScopes(scopes);
  app.decorate("mobileScopes", { getter: () => view });
  app.addHook("onRoute", (route) => {
    const { method, url, config, handler } = route;
    if (started && (inMobileApi(url) || config?.mobileScopes)) throw new Error("Mobile routes must be registered before startup");
    const declarations = config?.mobileScopes?.map((scope) => validateMobileScope(url, scope)) ?? [];
    if (declarations.length && !inMobileApi(url)) throw new Error(`Mobile scopes cannot admit a legacy route: ${url}`);
    for (const scope of declarations) {
      for (const verb of scope.methods) {
        const key = mobileRouteKey(verb, url);
        const policies = declared.get(key) ?? new Set<string>();
        policies.add(JSON.stringify(scope));
        declared.set(key, policies);
      }
    }
    for (const verb of [method].flat()) {
      const key = mobileRouteKey(verb, url);
      if (inMobileApi(url) && routes.has(key)) throw new Error(`Duplicate mobile route: ${key}`);
      routes.add(key);
      const matches = declarations.filter((scope) => scope.methods.some((method) => method === verb));
      const existing = compatibility.get(key);
      if (matches.length > 1 || (matches.length && existing)) throw new Error(`Duplicate mobile scope: ${key}`);
      const scope = existing ?? matches[0];
      if (scope?.credentials === "legacy" && scope.accountAdmin?.operatorRequest) {
        route.handler = function (req, reply) {
          if (req.mobilePrincipal && isOperatorRequest(req)) consumeOperatorApproval(req, req.mobilePrincipal);
          return handler.call(this, req, reply);
        };
      }
      if (devicePolicy(scope)) {
        for (const hook of ["onRequest", "preParsing", "preValidation"] as const) {
          if (route[hook] !== undefined) throw new Error(`Mobile route ${key} cannot use a route-level ${hook} hook`);
        }
      }
      if (scope?.credentials === "device" && "operation" in scope && scope.operation && handler !== mobileOperationHandler) {
        throw new Error(`Mobile operation ${key} requires the fixed mobile operation handler`);
      }
      if (scope) scopes.set(key, deepFreeze(scope));
    }
  });
  app.addHook("onReady", async () => {
    for (const route of Object.values(mobileActionBrowserRoutes)) {
      if (!routes.has(mobileRouteKey("POST", route))) throw new Error(`Mobile command names an unknown browser action route: ${route}`);
    }
    for (const [key, policies] of declared) {
      if (policies.size !== 1 || !policies.has(JSON.stringify(scopes.get(key)))) throw new Error(`Mobile scope without a matching registered route: ${key}`);
    }
    for (const key of contentAdminCompatibility.keys()) {
      if (!scopes.has(key)) throw new Error(`Content administration policy names an unknown route: ${key}`);
    }
    for (const key of accountAdminCompatibility.keys()) {
      if (!scopes.has(key)) throw new Error(`Account and administration policy names an unknown route: ${key}`);
    }
    for (const key of sharingCompatibility.keys()) {
      if (!scopes.has(key)) throw new Error(`Sharing policy names an unknown route: ${key}`);
    }
    for (const key of spaceAdminCompatibility.keys()) {
      if (!scopes.has(key)) throw new Error(`Space administration policy names an unknown route: ${key}`);
    }
    for (const [key, entry] of scopes) {
      const scope = devicePolicy(entry);
      const guests = scope?.guests;
      if (guests && !routes.has(mobileRouteKey(guests.method, guests.route))) throw new Error(`Mobile scope ${key} names an unknown guest policy route`);
    }
    started = true;
  });
}

export function devicePolicy(scope: RegisteredMobileScope | undefined): DeviceRouteScope | undefined {
  if (scope?.credentials === "legacy") return scope.device;
  if (scope?.credentials === "device") return scope;
}

declare module "fastify" {
  interface FastifyContextConfig {
    mobileScopes?: readonly MobileRouteScope[];
  }
  interface FastifyInstance {
    readonly mobileScopes: ReadonlyMap<string, RegisteredMobileScope>;
  }
}
