import {
  ROU3_BUNDLE_JS,
  SLATE_SERVER_ALLOWED_IMPORTS,
  UFO_BUNDLE_JS,
  type SlateServerPackName,
} from "./generated-server-packs.js";

const VALID_IDENT_RE = /^[a-zA-Z_$][a-zA-Z0-9_$]*$/;
const PREPARED_SERVER_CACHE_MAX = 32;
const SERVER_ALLOWED_IMPORT_SET: ReadonlySet<string> = new Set(SLATE_SERVER_ALLOWED_IMPORTS);

export interface PreparedServerModule {
  readonly body: string;
  readonly exportNames: ReadonlySet<string>;
  readonly usedPacks: readonly SlateServerPackName[];
}

const isServerPackName = (specifier: string): specifier is SlateServerPackName =>
  SERVER_ALLOWED_IMPORT_SET.has(specifier);

function rewriteServerImport(
  statement: string,
  specifier: SlateServerPackName,
): string {
  const body = statement.trim().replace(/^import\s+/, "").trim();
  if (body.startsWith('"') || body.startsWith("'")) {
    return `__slatePack(${JSON.stringify(specifier)});`;
  }
  const fromIndex = body.search(/\s+from\s+["']/);
  const clause = (fromIndex >= 0 ? body.slice(0, fromIndex) : body).trim();
  if (clause.startsWith("*")) {
    const namespace = /^\*\s+as\s+([A-Za-z_$][A-Za-z0-9_$]*)$/.exec(clause)?.[1];
    if (!namespace) throw new Error(`slate_imports_invalid:${specifier}`);
    return `const ${namespace} = __slatePack(${JSON.stringify(specifier)});`;
  }
  const braceStart = clause.indexOf("{");
  const braceEnd = clause.lastIndexOf("}");
  const namedPart =
    braceStart >= 0 && braceEnd > braceStart ? clause.slice(braceStart + 1, braceEnd) : "";
  const defaultPart = (braceStart >= 0 ? clause.slice(0, braceStart) : clause)
    .replace(/,\s*$/, "")
    .trim();
  const bindings: string[] = [];
  if (defaultPart) {
    if (!VALID_IDENT_RE.test(defaultPart)) throw new Error(`slate_imports_invalid:${specifier}`);
    bindings.push(`default: ${defaultPart}`);
  }
  for (const raw of namedPart.split(",")) {
    const item = raw.trim().replace(/^type\s+/, "");
    if (!item) continue;
    const match = /^([A-Za-z_$][A-Za-z0-9_$]*)(?:\s+as\s+([A-Za-z_$][A-Za-z0-9_$]*))?$/.exec(item);
    if (!match) throw new Error(`slate_imports_invalid:${specifier}`);
    const imported = match[1]!;
    const local = match[2] ?? imported;
    bindings.push(imported === local ? local : `${imported}: ${local}`);
  }
  if (bindings.length === 0) return `__slatePack(${JSON.stringify(specifier)});`;
  return `const { ${bindings.join(", ")} } = __slatePack(${JSON.stringify(specifier)});`;
}

const preparedServerCache = new Map<string, Promise<PreparedServerModule>>();

export function prepareServerModule(source: string): Promise<PreparedServerModule> {
  const cached = preparedServerCache.get(source);
  if (cached) return cached;
  const pending = import("es-module-lexer/minimal/js").then(async ({ init, parse }) => {
    await init();
    const [imports, exports] = parse(source);
    const usedPackSet = new Set<SlateServerPackName>();
    const importReplacements: Array<{
      readonly start: number;
      readonly end: number;
      readonly text: string;
    }> = [];
    for (const entry of imports) {
      if (entry.t === 3) continue;
      if (entry.d >= 0) {
        throw new Error(`slate_imports_disallowed:${entry.n ?? "dynamic"}`);
      }
      const specifier = entry.n;
      if (specifier === undefined || !isServerPackName(specifier)) {
        throw new Error(`slate_imports_disallowed:${specifier ?? "dynamic"}`);
      }
      usedPackSet.add(specifier);
      importReplacements.push({
        start: entry.ss,
        end: entry.se,
        text: rewriteServerImport(source.slice(entry.ss, entry.se), specifier),
      });
    }
    const exportNames = new Set<string>();
    const exportBindings: string[] = [];
    for (const exp of exports) {
      exportNames.add(exp.n);
      if (exp.n === "default") {
        const local =
          exp.ln && exp.ln !== "default" && VALID_IDENT_RE.test(exp.ln)
            ? exp.ln
            : "__tock_default__";
        exportBindings.push(`__exports["default"] = ${local};`);
      } else {
        const local = exp.ln && VALID_IDENT_RE.test(exp.ln) ? exp.ln : exp.n;
        if (VALID_IDENT_RE.test(local)) {
          exportBindings.push(`__exports[${JSON.stringify(exp.n)}] = ${local};`);
        }
      }
    }
    let withRewrittenImports = source;
    for (let index = importReplacements.length - 1; index >= 0; index -= 1) {
      const replacement = importReplacements[index]!;
      withRewrittenImports =
        withRewrittenImports.slice(0, replacement.start) +
        replacement.text +
        withRewrittenImports.slice(replacement.end);
    }
    const transformed = withRewrittenImports
      .replace(
        /^\s*export\s+default\s+(?=(?:async\s+)?function\s+[a-zA-Z_$][a-zA-Z0-9_$]*)/gm,
        "",
      )
      .replace(/^\s*export\s+default\s+/gm, "const __tock_default__ = ")
      .replace(/^\s*export\s*\{[^}]*\}\s*;?/gm, "")
      .replace(
        /^\s*export\s+(?=(?:async\s+)?function\b|const\b|let\b|var\b|class\b)/gm,
        "",
      );
    const body = [
      "const __exports = Object.create(null);",
      transformed,
      ...exportBindings,
    ].join("\n");
    return {
      body,
      exportNames,
      usedPacks: [...usedPackSet],
    } as const;
  });
  preparedServerCache.set(source, pending);
  if (preparedServerCache.size > PREPARED_SERVER_CACHE_MAX) {
    const oldest = preparedServerCache.keys().next().value;
    if (oldest !== undefined) preparedServerCache.delete(oldest);
  }
  pending.catch(() => {
    preparedServerCache.delete(source);
  });
  return pending;
}

export const SERVER_RUNTIME_PRELUDE = [
  "var __slatePackModules = Object.create(null);",
  `(function () { ${ROU3_BUNDLE_JS}; __slatePackModules["rou3"] = __slatePackExport; })();`,
  `var __ufoPrelude = (function () { ${UFO_BUNDLE_JS}; return __slatePackExport; })();`,
  "function __slatePack(name) {",
  "  var mod = __slatePackModules[name];",
  "  if (!mod) throw new Error('slate_pack_unavailable:' + name);",
  "  return mod;",
  "}",
  "function __slateSqlFragment(text, values) {",
  "  return { __slateSql: true, text, values, statement: text, sql: text, toString() { return text; } };",
  "}",
  "function __slateSqlSplice(parts, value) {",
  "  if (value && typeof value === 'object' && value.__slateSql === true) {",
  "    parts.text += value.text;",
  "    for (let i = 0; i < value.values.length; i += 1) parts.values.push(value.values[i]);",
  "  } else if (value && typeof value === 'object' && value.__slateSqlRaw === true) {",
  "    parts.text += String(value.value);",
  "  } else {",
  "    parts.text += '?';",
  "    parts.values.push(value);",
  "  }",
  "}",
  "function sql(strings, ...values) {",
  "  if (!Array.isArray(strings)) throw new Error('sql_must_be_used_as_tagged_template');",
  "  const parts = { text: '', values: [] };",
  "  for (let i = 0; i < strings.length; i += 1) {",
  "    parts.text += String(strings[i]);",
  "    if (i < values.length) __slateSqlSplice(parts, values[i]);",
  "  }",
  "  return __slateSqlFragment(parts.text, parts.values);",
  "}",
  "sql.raw = function (value) {",
  "  return { __slateSqlRaw: true, value: value === null || value === undefined ? '' : String(value) };",
  "};",
  "sql.join = function (items, separator) {",
  "  const list = Array.from(items || []);",
  "  const sep = separator === undefined ? ',' : String(separator);",
  "  const parts = { text: '', values: [] };",
  "  for (let i = 0; i < list.length; i += 1) {",
  "    if (i > 0) parts.text += sep;",
  "    __slateSqlSplice(parts, list[i]);",
  "  }",
  "  return __slateSqlFragment(parts.text, parts.values);",
  "};",
  "function __slateSqlResolve(query) {",
  "  if (query && typeof query === 'object') {",
  "    if (query.__slateSql === true) return { text: query.text, values: query.values };",
  "    if (query.__slateSqlRaw === true) return { text: String(query.value), values: [] };",
  "    if (typeof query.text === 'string' && Array.isArray(query.values)) return { text: query.text, values: query.values };",
  "  }",
  "  return null;",
  "}",
  "function __slateSqlCall(...args) {",
  "  const query = args[0];",
  "  if (Array.isArray(query)) {",
  "    const tagged = sql(...args);",
  "    return __slate.sql(tagged.text, tagged.values);",
  "  }",
  "  const resolved = __slateSqlResolve(query);",
  "  if (resolved) return __slate.sql(resolved.text, resolved.values);",
  "  return __slate.sql(args[0], args[1]);",
  "}",
  "class Response {",
  "  constructor(body, init) {",
  "    const options = init && typeof init === 'object' ? init : {};",
  "    this.status = typeof options.status === 'number' ? options.status : 200;",
  "    this.headers = options.headers && typeof options.headers === 'object' ? options.headers : {};",
  "    this.body = body === undefined || body === null ? '' : typeof body === 'string' ? body : String(body);",
  "  }",
  "  async text() { return String(this.body); }",
  "  async json() { return JSON.parse(this.body || 'null'); }",
  "}",
  "Response.json = function (data, init) {",
  "  const options = init && typeof init === 'object' ? init : {};",
  "  const headers = Object.assign({ 'content-type': 'application/json; charset=utf-8' }, options.headers || {});",
  "  const encoded = JSON.stringify(data === undefined ? null : data);",
  "  return new Response(encoded === undefined ? 'null' : encoded, Object.assign({}, options, { headers }));",
  "};",
  "function __slateRequest(raw) {",
  "  const source = raw && typeof raw === 'object' ? raw : {};",
  "  const req = {",
  "    method: String(source.method || 'GET').toUpperCase(),",
  "    url: String(source.url || '/'),",
  "    headers: source.headers && typeof source.headers === 'object' ? source.headers : {},",
  "    body: source.body === undefined ? null : source.body,",
  "  };",
  "  req.text = async function () {",
  "    if (typeof req.body === 'string') return req.body;",
  "    if (req.body === null || req.body === undefined) return '';",
  "    return JSON.stringify(req.body);",
  "  };",
  "  req.json = async function () {",
  "    const text = await req.text();",
  "    if (!text) return null;",
  "    try {",
  "      return JSON.parse(text);",
  "    } catch (cause) {",
  "      const error = new Error('invalid_json');",
  "      error.status = 400;",
  "      error.code = 'invalid_json';",
  "      throw error;",
  "    }",
  "  };",
  "  return req;",
  "}",
  "function __slateRouter() {",
  "  const rou3 = __slatePack('rou3');",
  "  const ufo = __ufoPrelude;",
  "  const routes = rou3.createRouter();",
  "  const scopedRouter = rou3.createRouter();",
  "  const middlewares = [];",
  "  const routeMethods = [];",
  "  let middlewareOrder = 0;",
  "  const routePath = (pattern) => {",
  "    let path = String(pattern || '/');",
  "    if (path[0] !== '/') path = '/' + path;",
  "    return ufo.withoutTrailingSlash(path) || '/';",
  "  };",
  "  const register = (method, pattern, handler) => {",
  "    if (typeof pattern !== 'string' || typeof handler !== 'function') throw new Error('router_invalid_route');",
  "    rou3.addRoute(routes, method, routePath(pattern), handler);",
  "    if (routeMethods.indexOf(method) < 0) routeMethods.push(method);",
  "    return api;",
  "  };",
  "  const addMiddleware = (pattern, handler) => {",
  "    if (typeof pattern === 'function' && handler === undefined) {",
  "      handler = pattern;",
  "      pattern = null;",
  "    }",
  "    if (typeof handler !== 'function') throw new Error('router_invalid_middleware');",
  "    const order = middlewareOrder++;",
  "    if (typeof pattern === 'string') {",
  "      const path = routePath(pattern);",
  "      rou3.addRoute(scopedRouter, '', path, { order });",
  "      middlewares.push({ order, scoped: true, handler });",
  "      return api;",
  "    }",
  "    middlewares.push({ order, scoped: false, handler });",
  "    return api;",
  "  };",
  "  const api = {",
  "    get: (pattern, handler) => register('GET', pattern, handler),",
  "    head: (pattern, handler) => register('HEAD', pattern, handler),",
  "    post: (pattern, handler) => register('POST', pattern, handler),",
  "    patch: (pattern, handler) => register('PATCH', pattern, handler),",
  "    delete: (pattern, handler) => register('DELETE', pattern, handler),",
  "    put: (pattern, handler) => register('PUT', pattern, handler),",
  "    use: (pattern, handler) => addMiddleware(pattern, handler),",
  "    handle: async (request) => {",
  "      const req = __slateRequest(request);",
  "      const parsed = ufo.parseURL(req.url || '/');",
  "      let path = parsed.pathname || '/';",
  "      if (path[0] !== '/') path = '/' + path;",
  "      path = ufo.withoutTrailingSlash(path) || '/';",
  "      const query = ufo.parseQuery(parsed.search || '');",
  "      let matched = rou3.findRoute(routes, req.method, path);",
  "      let headFallback = false;",
  "      if (!matched && req.method === 'HEAD') {",
  "        const getMatched = rou3.findRoute(routes, 'GET', path);",
  "        if (getMatched) { matched = getMatched; headFallback = true; }",
  "      }",
  "      if (!matched) {",
  "        const allowed = [];",
  "        const seenAllowed = new Set();",
  "        for (let i = 0; i < routeMethods.length; i += 1) {",
  "          const method = routeMethods[i];",
  "          if (rou3.findRoute(routes, method, path)) {",
  "            if (!seenAllowed.has(method)) { seenAllowed.add(method); allowed.push(method); }",
  "            if (method === 'GET' && !seenAllowed.has('HEAD')) { seenAllowed.add('HEAD'); allowed.push('HEAD'); }",
  "          }",
  "        }",
  "        if (allowed.length > 0) {",
  "          return Response.json({ error: 'method_not_allowed', allowed }, { status: 405, headers: { allow: allowed.join(', ') } });",
  "        }",
  "        return Response.json({ error: 'not_found', path }, { status: 404 });",
  "      }",
  "      const rawParams = matched.params || {};",
  "      const params = {};",
  "      for (const key of Object.keys(rawParams)) {",
  "        const value = rawParams[key];",
  "        let decoded = value;",
  "        try { decoded = decodeURIComponent(String(value)); } catch (cause) { decoded = value; }",
  "        params[key] = decoded;",
  "      }",
  "      const activeOrders = new Set();",
  "      for (const entry of rou3.findAllRoutes(scopedRouter, '', path)) {",
  "        if (entry.data && typeof entry.data.order === 'number') activeOrders.add(entry.data.order);",
  "      }",
  "      const chain = middlewares",
  "        .filter((entry) => !entry.scoped || activeOrders.has(entry.order))",
  "        .map((entry) => entry.handler);",
  "      const routeHandler = matched.data;",
  "      const user = typeof __user === 'undefined' ? null : __user;",
  "      const baseCtx = { params, query, url: req.url, user, env };",
  "      const ctx = Object.assign({}, params, baseCtx, {",
  "        param: (name) => params[name],",
  "        json: (data, status = 200, headers = {}) => Response.json(data, { status, headers }),",
  "        text: (body, status = 200, headers = {}) => new Response(",
  "          body === undefined || body === null ? '' : String(body),",
  "          { status, headers: Object.assign({ 'content-type': 'text/plain; charset=utf-8' }, headers || {}) },",
  "        ),",
  "      });",
  "      const dispatch = async (index) => {",
  "        if (index >= chain.length) return await routeHandler(req, ctx);",
  "        let downstream;",
  "        const next = () => {",
  "          if (downstream === undefined) downstream = dispatch(index + 1);",
  "          return downstream;",
  "        };",
  "        const result = await chain[index](req, ctx, next);",
  "        if (result !== undefined) return result;",
  "        if (downstream !== undefined) return await downstream;",
  "        return undefined;",
  "      };",
  "      try {",
  "        const result = await dispatch(0);",
  "        let response;",
  "        if (result === undefined || result === null) response = new Response(null, { status: 204 });",
  "        else if (typeof result === 'string') response = new Response(result, { status: 200 });",
  "        else if (typeof result === 'object' && !(result instanceof Response) && typeof result.status !== 'number') response = Response.json(result);",
  "        else response = result;",
  "        if (headFallback) return new Response('', { status: response.status, headers: response.headers });",
  "        return response;",
  "      } catch (cause) {",
  "        const status = cause && typeof cause.status === 'number' ? cause.status : 500;",
  "        const code = cause && typeof cause.code === 'string' ? cause.code : status >= 500 ? 'internal_error' : 'request_error';",
  "        const message = cause && cause.message ? String(cause.message) : String(cause);",
  "        if (status >= 500) console.error('router_error', message);",
  "        return Response.json({ error: code, message }, { status });",
  "      }",
  "    },",
  "  };",
  "  return api;",
  "}",
  "const __slateUfo = __ufoPrelude;",
  "const env = Object.freeze({",
  "  sql: __slateSqlCall,",
  "  db: Object.freeze({",
  "    get: (key) => __slate.kvGet(key),",
  "    set: (key, value, ttlSeconds) => __slate.kvSet(key, value, ttlSeconds),",
  "    delete: (key) => __slate.kvDelete(key),",
  "    list: (prefix) => __slate.kvList(prefix),",
  "  }),",
  "  secret: (name) => __slate.secret(name),",
  "  fetch: (url, init) => __slate.fetch(url, init),",
  "  emit: (name, payload) => __slate.emit(name, payload),",
  "  broadcast: (topic, payload) => __slate.broadcast(topic, payload),",
  "  email: Object.freeze({ send: (message) => __slate.emailSend(message) }),",
  "  ai: Object.freeze({ complete: (input) => __slate.aiComplete(input) }),",
  "  notify: (input) => __slate.notify(input),",
  "  mcp: Object.freeze({",
  "    call: (server, tool, args) => __slate.mcpCall(server, tool, args),",
  "    list: (server) => __slate.mcpList(server),",
  "  }),",
  "  url: Object.freeze({",
  "    parseURL: (...args) => __slateUfo.parseURL(...args),",
  "    parseQuery: (...args) => __slateUfo.parseQuery(...args),",
  "    withQuery: (...args) => __slateUfo.withQuery(...args),",
  "    joinURL: (...args) => __slateUfo.joinURL(...args),",
  "    withoutTrailingSlash: (...args) => __slateUfo.withoutTrailingSlash(...args),",
  "    cleanDoubleSlashes: (...args) => __slateUfo.cleanDoubleSlashes(...args),",
  "  }),",
  "  router: () => __slateRouter(),",
  "});",
].join("\n");

export const SERVER_INVOKE_PRELUDE = [
  "function __slateHandler(value) {",
  "  if (typeof value === 'function') return { fn: value, receiver: undefined };",
  "  if (value && typeof value === 'object') {",
  "    if (typeof value.run === 'function') return { fn: value.run, receiver: value };",
  "    if (typeof value.handler === 'function') return { fn: value.handler, receiver: value };",
  "    if (typeof value.execute === 'function') return { fn: value.execute, receiver: value };",
  "  }",
  "  return undefined;",
  "}",
  "function __slateMapHandler(map, name) {",
  "  if (!map || typeof map !== 'object') return undefined;",
  "  if (Array.isArray(map)) {",
  "    for (const item of map) {",
  "      if (item && typeof item === 'object' && item.name === name) {",
  "        const found = __slateHandler(item);",
  "        if (found) return found;",
  "      }",
  "    }",
  "    return undefined;",
  "  }",
  "  return __slateHandler(map[name]);",
  "}",
  "function __slateResolve(kind, name) {",
  "  const def = __exports.default;",
  "  if (kind === 'fetch') {",
  "    if (typeof def === 'function') return { fn: def, receiver: undefined };",
  "    if (def && typeof def === 'object' && typeof def.fetch === 'function') {",
  "      return { fn: def.fetch, receiver: def };",
  "    }",
  "    if (typeof __exports.fetch === 'function') {",
  "      return { fn: __exports.fetch, receiver: undefined };",
  "    }",
  "    return undefined;",
  "  }",
  "  const plural = kind === 'tool' ? 'tools' : kind === 'prompt' ? 'prompts' : kind === 'webhook' ? 'webhooks' : 'cron';",
  "  const directMaps = [",
  "    __exports[plural],",
  "    __exports[kind + 'Handlers'],",
  "    def && typeof def === 'object' ? def[plural] : undefined,",
  "    def && typeof def === 'object' ? def[kind + 'Handlers'] : undefined,",
  "  ];",
  "  for (const map of directMaps) {",
  "    const found = __slateMapHandler(map, name);",
  "    if (found) return found;",
  "  }",
  "  const named = __exports[kind + '_' + name] || __exports[kind + ':' + name] || __exports[kind + '/' + name];",
  "  if (named) {",
  "    const found = __slateHandler(named);",
  "    if (found) return found;",
  "  }",
  "  return undefined;",
  "}",
  "const __target = __slateResolve(__kind, __name);",
  "if (!__target) throw new Error(__kind + '_not_found:' + (__name || ''));",
  "if (__kind === 'fetch') {",
  "  return await __target.fn.call(__target.receiver, __request, env, __user);",
  "}",
  "if (__kind === 'tool' || __kind === 'prompt') {",
  "  return await __target.fn.call(__target.receiver, __args, env, __user);",
  "}",
  "if (__kind === 'cron') {",
  "  return await __target.fn.call(__target.receiver, env);",
  "}",
  "if (__kind === 'webhook') {",
  "  return await __target.fn.call(__target.receiver, __payload, { env, headers: __headers, deliveryId: __deliveryId });",
  "}",
  "throw new Error('slate_invalid_export_kind:' + __kind);",
].join("\n");
