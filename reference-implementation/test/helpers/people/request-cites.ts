// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * Which requests a named test sends, read from its source: the route a proof test claims to exercise.
 *
 * This backs a request-citation ratchet: each `protocol_credential` manifest entry must cite a test that sends a request
 * with that method and path and uses the answer in an assertion. It does not show whose data came back: a status check
 * passes the first gate, and any identity assertion in the test passes the second. The proof of whose data came back is
 * the cited test, executed, with a second person acting against the first person's code or id.
 *
 * A name or a path in a comment, a string that is never sent, or a request whose answer no assertion reads must not
 * count. This follows what a test does: it finds `test("name", ...)` (the title may be a file-level constant), walks the
 * body, and for every call that sends a request (`fetch`, `.get`, `.post`, `.as`, `.rs`) or calls a function declared in
 * the same file (a wrapper such as `send(path, init)`) it works out the method and path, binding each wrapper's
 * parameters to the call's arguments. Constants, template strings, `new URL(path, base)`, `.pathname`, loop variables
 * over literal arrays and `??` / `?:` defaults are followed. A request counts only when its answer reaches an
 * assertion: it sits inside an `assert.*` call, or the name it is bound to is read by one.
 *
 * Code that does not run does not count: a branch whose condition is statically false, the right side of `false && x`,
 * and a function that nothing calls. A callback is read only where its caller is known to run it (`.map`, `.forEach`,
 * `.then`, `assert.rejects`, `new Promise`, an immediately invoked function). An assignment (`p = "/b"`, `p += "/x"`,
 * `config.path = "/b"`) changes what the name holds from then on; inside a branch, loop or callback that may not run it
 * adds a value and keeps the old one. Array pushes and element writes are not tracked.
 *
 * What it does not follow: a path built by a function it cannot read (another file, a computed key), or a loop over a
 * list it cannot see. Those requests are not found, so a proof that relies on them fails loudly instead of passing.
 * Where a method depends on something it cannot evaluate, the method is left unknown and does not match.
 */

import ts from "typescript";

type Val =
	| { k: "str"; s: string }
	| { k: "bool"; b: boolean }
	| { k: "undef" }
	| { k: "opaque" }
	| { k: "obj"; props: Map<string, Alts> }
	| { k: "arr"; items: Alts[] }
	| { k: "fn"; node: ts.FunctionLikeDeclaration; env: Env };
type Alts = Val[];

const UNKNOWN = "\u0000";
const OPAQUE: Alts = [{ k: "opaque" }];
const MAX_ALTS = 8;
const MAX_DEPTH = 5;

class Env {
	private readonly vars = new Map<string, Alts>();
	private readonly parent: Env | null;
	constructor(parent: Env | null = null) {
		this.parent = parent;
	}
	set(name: string, value: Alts): void {
		this.vars.set(name, value);
	}
	get(name: string): Alts | undefined {
		return this.vars.get(name) ?? this.parent?.get(name);
	}
	/** Give an existing name a new value where it is declared; `merge` keeps the old values too (the assignment may not run). */
	assign(name: string, value: Alts, merge: boolean): boolean {
		const old = this.vars.get(name);
		if (old) {
			this.vars.set(name, merge ? uniq([...old, ...value]) : value);
			return true;
		}
		return this.parent?.assign(name, value, merge) ?? false;
	}
}

/** What the walk knows about where it is: whether the answer feeds an assertion, and whether this code may not run. */
interface Ctx {
	asserted: boolean;
	bound: Set<string> | null;
	/** True inside a branch, loop body or callback that may not run: an assignment there adds a value, it does not replace. */
	conditional: boolean;
	depth: number;
}

/** Callees that run the function they are given, so a request inside it is sent. */
const RUNS_CALLBACK =
	/(?:^|\.)(?:map|forEach|filter|flatMap|some|every|find|findIndex|reduce|then|catch|finally|test|it|before|after|beforeEach|afterEach|rejects|doesNotReject|throws|doesNotThrow)$/;
/** Of those, the ones that may run it zero times or only on failure. */
const MAY_NOT_RUN = /(?:^|\.)(?:map|forEach|filter|flatMap|some|every|find|findIndex|reduce|catch)$/;
/** Of those, the ones that call it once per item of the array they are called on. */
const PER_ITEM = /(?:^|\.)(?:map|forEach|filter|flatMap|some|every|find|findIndex)$/;

export interface SentRequest {
	method: string;
	/** The path with the origin and query removed; an unknown piece is `\u0000`. */
	path: string;
	/** The answer reaches an `assert.*` call. */
	asserted: boolean;
}

export interface TestRequests {
	requests: SentRequest[];
	/** The text of every `assert.*` call in the test body itself, whitespace collapsed. */
	assertions: string[];
}

function uniq(alts: Alts): Alts {
	const seen = new Set<string>();
	const out: Alts = [];
	for (const value of alts) {
		const key = value.k === "str" ? `s:${value.s}` : value.k === "bool" ? `b:${value.b}` : value.k;
		if (value.k === "obj" || value.k === "arr" || value.k === "fn") {
			out.push(value);
		} else if (!seen.has(key)) {
			seen.add(key);
			out.push(value);
		}
	}
	return out.slice(0, MAX_ALTS * 2);
}

function truthy(value: Val): boolean[] {
	switch (value.k) {
		case "undef":
			return [false];
		case "bool":
			return [value.b];
		case "str":
			return [value.s !== ""];
		case "obj":
		case "arr":
		case "fn":
			return [true];
		default:
			return [true, false];
	}
}

function text(node: ts.Node, file: ts.SourceFile): string {
	return node.getText(file);
}

class Reader {
	readonly requests: SentRequest[] = [];
	readonly assertions: string[] = [];
	readonly global = new Env();
	private readonly file: ts.SourceFile;

	constructor(file: ts.SourceFile) {
		this.file = file;
		// File-level constants and functions, in order, so a later function body sees them all.
		for (const statement of file.statements) {
			if (ts.isFunctionDeclaration(statement) && statement.name) {
				this.global.set(statement.name.text, [{ env: this.global, k: "fn", node: statement }]);
			} else if (ts.isVariableStatement(statement)) {
				this.declare(statement.declarationList, this.global);
			}
		}
	}

	/** Bind the names a declaration list introduces. A function value keeps its defining scope. */
	declare(list: ts.VariableDeclarationList, env: Env): void {
		for (const declaration of list.declarations) {
			if (!ts.isIdentifier(declaration.name)) {
				this.bindOpaque(declaration.name, env);
				continue;
			}
			const initializer = declaration.initializer;
			if (initializer && (ts.isArrowFunction(initializer) || ts.isFunctionExpression(initializer))) {
				env.set(declaration.name.text, [{ env, k: "fn", node: initializer }]);
			} else {
				env.set(declaration.name.text, initializer ? this.ev(initializer, env) : OPAQUE);
			}
		}
	}

	private bindOpaque(name: ts.BindingName, env: Env): void {
		if (ts.isIdentifier(name)) env.set(name.text, OPAQUE);
		else for (const element of name.elements) if (ts.isBindingElement(element)) this.bindOpaque(element.name, env);
	}

	ev(node: ts.Node, env: Env): Alts {
		if (ts.isParenthesizedExpression(node) || ts.isAsExpression(node) || ts.isNonNullExpression(node) || ts.isAwaitExpression(node) || ts.isSatisfiesExpression(node)) {
			return this.ev(node.expression, env);
		}
		if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) return [{ k: "str", s: node.text }];
		if (node.kind === ts.SyntaxKind.TrueKeyword) return [{ b: true, k: "bool" }];
		if (node.kind === ts.SyntaxKind.FalseKeyword) return [{ b: false, k: "bool" }];
		if (node.kind === ts.SyntaxKind.NullKeyword) return [{ k: "undef" }];
		if (ts.isNumericLiteral(node)) return [{ b: Number(node.text) !== 0, k: "bool" }];
		if (ts.isIdentifier(node)) {
			if (node.text === "undefined") return [{ k: "undef" }];
			return env.get(node.text) ?? OPAQUE;
		}
		if (ts.isTemplateExpression(node)) {
			let parts: string[] = [node.head.text];
			for (const span of node.templateSpans) {
				const pieces = this.ev(span.expression, env).map((value) => (value.k === "str" ? value.s : UNKNOWN));
				parts = parts.flatMap((head) => pieces.map((piece) => head + piece + span.literal.text)).slice(0, MAX_ALTS);
			}
			return uniq(parts.map((s) => ({ k: "str", s })));
		}
		if (ts.isBinaryExpression(node)) return this.binary(node, env);
		if (ts.isPrefixUnaryExpression(node) && node.operator === ts.SyntaxKind.ExclamationToken) {
			const flags = this.ev(node.operand, env).flatMap(truthy);
			return uniq([...new Set(flags)].map((b) => ({ b: !b, k: "bool" })));
		}
		if (ts.isConditionalExpression(node)) {
			const flags = new Set(this.ev(node.condition, env).flatMap(truthy));
			const out: Alts = [];
			if (flags.has(true)) out.push(...this.ev(node.whenTrue, env));
			if (flags.has(false)) out.push(...this.ev(node.whenFalse, env));
			return uniq(out);
		}
		if (ts.isPropertyAccessExpression(node)) {
			const name = node.name.text;
			return uniq(
				this.ev(node.expression, env).flatMap((value): Alts => {
					if (value.k === "obj") return value.props.get(name) ?? [{ k: "undef" }];
					if (value.k === "str") {
						if (name === "pathname") return [{ k: "str", s: value.s.split(/[?#]/)[0] as string }];
						if (name === "search") return [{ k: "str", s: `?${UNKNOWN}` }];
						if (name === "href") return [value];
					}
					return OPAQUE;
				}),
			);
		}
		if (ts.isObjectLiteralExpression(node)) {
			const props = new Map<string, Alts>();
			for (const property of node.properties) {
				if (ts.isPropertyAssignment(property)) props.set(property.name.getText(this.file), this.ev(property.initializer, env));
				else if (ts.isShorthandPropertyAssignment(property)) props.set(property.name.text, env.get(property.name.text) ?? OPAQUE);
			}
			return [{ k: "obj", props }];
		}
		if (ts.isArrayLiteralExpression(node)) {
			return [{ items: node.elements.map((element) => this.ev(element, env)), k: "arr" }];
		}
		if (ts.isNewExpression(node)) {
			const callee = text(node.expression, this.file);
			if (callee === "URL" && node.arguments?.[0]) return this.ev(node.arguments[0], env);
			return OPAQUE;
		}
		if (ts.isCallExpression(node)) {
			const callee = text(node.expression, this.file);
			if (/(?:^|\.)(?:toString|encodeURIComponent|String|stringify|join)$/.test(callee)) return [{ k: "str", s: UNKNOWN }];
			return OPAQUE;
		}
		return OPAQUE;
	}

	private binary(node: ts.BinaryExpression, env: Env): Alts {
		const op = node.operatorToken.kind;
		const left = this.ev(node.left, env);
		if (op === ts.SyntaxKind.PlusToken) {
			const right = this.ev(node.right, env);
			const out: Alts = [];
			for (const a of left)
				for (const b of right)
					out.push({ k: "str", s: (a.k === "str" ? a.s : UNKNOWN) + (b.k === "str" ? b.s : UNKNOWN) });
			return uniq(out);
		}
		if (op === ts.SyntaxKind.QuestionQuestionToken) {
			const out: Alts = left.filter((value) => value.k !== "undef");
			if (left.some((value) => value.k === "undef")) out.push(...this.ev(node.right, env));
			return uniq(out);
		}
		if (op === ts.SyntaxKind.BarBarToken || op === ts.SyntaxKind.AmpersandAmpersandToken) {
			const or = op === ts.SyntaxKind.BarBarToken;
			const out: Alts = [];
			let falls = false;
			for (const value of left) {
				for (const flag of truthy(value)) {
					if (flag === or) out.push(value);
					else falls = true;
				}
			}
			if (falls) out.push(...this.ev(node.right, env));
			return uniq(out);
		}
		if (
			op === ts.SyntaxKind.EqualsEqualsEqualsToken ||
			op === ts.SyntaxKind.ExclamationEqualsEqualsToken ||
			op === ts.SyntaxKind.EqualsEqualsToken ||
			op === ts.SyntaxKind.ExclamationEqualsToken
		) {
			const negate = op === ts.SyntaxKind.ExclamationEqualsEqualsToken || op === ts.SyntaxKind.ExclamationEqualsToken;
			const rightIsUndefined = ts.isIdentifier(node.right) && node.right.text === "undefined";
			if (rightIsUndefined) {
				// An unknown value counts as defined: it came from an expression, not from a missing argument.
				const flags = new Set(left.map((value) => value.k === "undef"));
				return uniq([...flags].map((isUndefined) => ({ b: negate ? !isUndefined : isUndefined, k: "bool" })));
			}
		}
		return [{ b: true, k: "bool" }, { b: false, k: "bool" }];
	}

	/** Run a function body with its parameters bound to the call's arguments. */
	expand(fn: Extract<Val, { k: "fn" }>, args: Alts[], ctx: Ctx): void {
		if (ctx.depth > MAX_DEPTH) return;
		const env = new Env(fn.env);
		fn.node.parameters.forEach((param, index) => {
			if (!ts.isIdentifier(param.name)) return this.bindOpaque(param.name, env);
			const given = args[index];
			if (given) env.set(param.name.text, given);
			else env.set(param.name.text, param.initializer ? this.ev(param.initializer, env) : [{ k: "undef" }]);
		});
		const body = fn.node.body;
		if (body) this.walk(body, env, { ...ctx, depth: ctx.depth + 1 });
	}

	/** Walk a branch that runs only when `flag` holds; skip it when the condition can never take that value. */
	private branch(node: ts.Node | undefined, flags: Set<boolean>, wanted: boolean, env: Env, ctx: Ctx): void {
		if (!node || !flags.has(wanted)) return;
		this.walk(node, env, { ...ctx, conditional: ctx.conditional || flags.size > 1 });
	}

	/** Collect the requests in a node; `ctx.asserted` is whether the enclosing expression feeds an assertion. */
	walk(node: ts.Node, env: Env, ctx: Ctx): void {
		if (ts.isVariableStatement(node)) {
			for (const declaration of node.declarationList.declarations) {
				const initializer = declaration.initializer;
				if (initializer && !(ts.isArrowFunction(initializer) || ts.isFunctionExpression(initializer))) {
					this.walk(initializer, env, { ...ctx, bound: namesIn(declaration.name) });
				}
			}
			this.declare(node.declarationList, env);
			return;
		}
		if (ts.isForOfStatement(node) && ts.isVariableDeclarationList(node.initializer)) {
			const declaration = node.initializer.declarations[0];
			const iterable = this.ev(node.expression, env);
			const inner = new Env(env);
			if (declaration && ts.isIdentifier(declaration.name)) {
				const items = iterable.flatMap((value) => (value.k === "arr" ? value.items.flat() : OPAQUE));
				inner.set(declaration.name.text, uniq(items.length > 0 ? items : OPAQUE));
			}
			this.walk(node.statement, inner, { ...ctx, conditional: true });
			return;
		}
		if (ts.isForStatement(node) || ts.isWhileStatement(node) || ts.isDoStatement(node) || ts.isForInStatement(node) || ts.isForOfStatement(node)) {
			ts.forEachChild(node, (child) => this.walk(child, env, { ...ctx, conditional: true }));
			return;
		}
		if (ts.isCatchClause(node)) {
			ts.forEachChild(node, (child) => this.walk(child, env, { ...ctx, conditional: true }));
			return;
		}
		if (ts.isIfStatement(node)) {
			const flags = new Set(this.ev(node.expression, env).flatMap(truthy));
			this.walk(node.expression, env, ctx);
			this.branch(node.thenStatement, flags, true, env, ctx);
			this.branch(node.elseStatement, flags, false, env, ctx);
			return;
		}
		if (ts.isConditionalExpression(node)) {
			const flags = new Set(this.ev(node.condition, env).flatMap(truthy));
			this.walk(node.condition, env, ctx);
			this.branch(node.whenTrue, flags, true, env, ctx);
			this.branch(node.whenFalse, flags, false, env, ctx);
			return;
		}
		if (ts.isBinaryExpression(node)) {
			const op = node.operatorToken.kind;
			if (op === ts.SyntaxKind.AmpersandAmpersandToken || op === ts.SyntaxKind.BarBarToken || op === ts.SyntaxKind.QuestionQuestionToken) {
				this.walk(node.left, env, ctx);
				const left = this.ev(node.left, env);
				const flags = new Set(left.flatMap(truthy));
				if (op === ts.SyntaxKind.QuestionQuestionToken) {
					// The right side runs only when the left is undefined.
					if (left.some((value) => value.k === "undef" || value.k === "opaque")) this.walk(node.right, env, { ...ctx, conditional: true });
				} else {
					this.branch(node.right, flags, op === ts.SyntaxKind.AmpersandAmpersandToken, env, ctx);
				}
				return;
			}
			if (op >= ts.SyntaxKind.FirstAssignment && op <= ts.SyntaxKind.LastAssignment) {
				this.walk(node.right, env, ctx);
				this.assign(node, env, ctx);
				return;
			}
		}
		if (ts.isArrowFunction(node) || ts.isFunctionExpression(node) || ts.isFunctionDeclaration(node)) {
			// A function that is only defined is not a call, and nothing here says it is called. Where the callee is known
			// to run it (`.map(...)`, an immediately invoked function, `new Promise(...)`) the call below expands it.
			if (ts.isFunctionDeclaration(node) && node.name) env.set(node.name.text, [{ env, k: "fn", node }]);
			return;
		}
		if (ts.isNewExpression(node) && text(node.expression, this.file) === "Promise") {
			for (const argument of node.arguments ?? []) {
				const inline = unwrap(argument);
				if (ts.isArrowFunction(inline) || ts.isFunctionExpression(inline)) this.expand({ env, k: "fn", node: inline }, [OPAQUE, OPAQUE], ctx);
				else this.walk(argument, env, ctx);
			}
			return;
		}
		if (ts.isCallExpression(node)) {
			const callee = text(node.expression, this.file);
			const isAssert = callee.startsWith("assert.") || callee === "assert";
			const inner = isAssert ? { ...ctx, asserted: true } : ctx;
			const head = unwrap(node.expression);
			if (ts.isArrowFunction(head) || ts.isFunctionExpression(head)) {
				// An immediately invoked function.
				this.expand({ env, k: "fn", node: head }, node.arguments.map((argument) => this.ev(argument, env)), inner);
			} else {
				this.callRequest(node, env, inner, callee);
				this.walk(node.expression, env, inner);
			}
			if (isAssert) this.assertions.push(text(node, this.file).replace(/\s+/g, " "));
			const runs = RUNS_CALLBACK.test(callee);
			for (const argument of node.arguments) {
				const inline = unwrap(argument);
				if (ts.isArrowFunction(inline) || ts.isFunctionExpression(inline)) {
					if (!runs) continue;
					const receiver = ts.isPropertyAccessExpression(node.expression) ? this.ev(node.expression.expression, env) : [];
					const items = PER_ITEM.test(callee) ? uniq(receiver.flatMap((value) => (value.k === "arr" ? value.items.flat() : OPAQUE))) : OPAQUE;
					this.expand({ env, k: "fn", node: inline }, [items.length > 0 ? items : OPAQUE, OPAQUE, OPAQUE], { ...inner, conditional: inner.conditional || MAY_NOT_RUN.test(callee) });
				} else {
					this.walk(argument, env, inner);
				}
			}
			return;
		}
		ts.forEachChild(node, (child) => this.walk(child, env, ctx));
	}

	/** An assignment gives its target a new value (`p = x`, `p += x`), or adds one when it may not run. */
	private assign(node: ts.BinaryExpression, env: Env, ctx: Ctx): void {
		const op = node.operatorToken.kind;
		const right = this.ev(node.right, env);
		const target = unwrap(node.left);
		const compute = (current: Alts): Alts => {
			if (op === ts.SyntaxKind.EqualsToken) return right;
			if (op === ts.SyntaxKind.PlusEqualsToken)
				return uniq(current.flatMap((a) => right.map((b): Val => ({ k: "str", s: (a.k === "str" ? a.s : UNKNOWN) + (b.k === "str" ? b.s : UNKNOWN) }))));
			return OPAQUE;
		};
		if (ts.isIdentifier(target)) {
			env.assign(target.text, compute(env.get(target.text) ?? OPAQUE), ctx.conditional);
		} else if (ts.isPropertyAccessExpression(target)) {
			for (const value of this.ev(target.expression, env)) {
				if (value.k !== "obj") continue;
				const old = value.props.get(target.name.text) ?? [{ k: "undef" }];
				const next = compute(old);
				value.props.set(target.name.text, ctx.conditional ? uniq([...old, ...next]) : next);
			}
		}
	}

	private callRequest(node: ts.CallExpression, env: Env, ctx: Ctx, callee: string): void {
		const asserted = ctx.asserted;
		const record = (method: string, path: string): void => {
			this.requests.push({ asserted, method, path });
			if (!asserted && ctx.bound) this.pending.push({ bound: ctx.bound, index: this.requests.length - 1 });
		};
		if (/(?:^|\.)(?:fetch|get|post|as|rs)$/.test(callee)) {
			const [target, init] = node.arguments;
			if (!target) return;
			const paths = this.ev(target, env).filter((value): value is Extract<Val, { k: "str" }> => value.k === "str");
			let methods: string[];
			if (/(?:^|\.)post$/.test(callee)) {
				methods = ["POST"];
			} else if (!init) {
				methods = ["GET"];
			} else {
				methods = this.ev(init, env).flatMap((value) => {
					if (value.k !== "obj") return [UNKNOWN];
					const method = value.props.get("method");
					if (!method) return ["GET"];
					return method.map((m) => (m.k === "str" ? m.s.toUpperCase() : UNKNOWN));
				});
			}
			for (const path of paths) for (const method of new Set(methods)) record(method, path.s);
			return;
		}
		if (ts.isIdentifier(node.expression) || ts.isPropertyAccessExpression(node.expression)) {
			const target = ts.isIdentifier(node.expression) ? env.get(node.expression.text) : undefined;
			for (const value of target ?? []) {
				if (value.k !== "fn") continue;
				const before = this.requests.length;
				const args = node.arguments.map((argument) => this.ev(argument, env));
				this.expand(value, args, ctx);
				if (!ctx.asserted && ctx.bound)
					for (let index = before; index < this.requests.length; index += 1)
						if (!this.requests[index]?.asserted) this.pending.push({ bound: ctx.bound, index });
			}
		}
	}

	/** Requests whose answer is bound to names; they count when an assertion reads one of the names. */
	readonly pending: { bound: Set<string>; index: number }[] = [];
}

function unwrap(node: ts.Node): ts.Node {
	let current = node;
	while (ts.isParenthesizedExpression(current) || ts.isAsExpression(current) || ts.isNonNullExpression(current) || ts.isAwaitExpression(current)) current = current.expression;
	return current;
}

function namesIn(name: ts.BindingName): Set<string> {
	const names = new Set<string>();
	const visit = (binding: ts.BindingName): void => {
		if (ts.isIdentifier(binding)) names.add(binding.text);
		else for (const element of binding.elements) if (ts.isBindingElement(element)) visit(element.name);
	};
	visit(name);
	return names;
}

function identifiersIn(node: ts.Node, into: Set<string>): void {
	if (ts.isIdentifier(node)) into.add(node.text);
	ts.forEachChild(node, (child) => identifiersIn(child, into));
}

/** The requests sent by the test with this title, or null when the file has no such test. */
export function requestsInTest(source: string, name: string): TestRequests | null {
	const file = ts.createSourceFile("proof.ts", source, ts.ScriptTarget.Latest, true);
	const reader = new Reader(file);
	let found: ts.CallExpression | null = null;
	const find = (node: ts.Node): void => {
		if (found) return;
		if (ts.isCallExpression(node) && text(node.expression, file) === "test" && node.arguments.length === 2) {
			const [title, callback] = node.arguments;
			const titles = title ? reader.ev(title, reader.global) : [];
			if (titles.some((value) => value.k === "str" && value.s === name) && callback && (ts.isArrowFunction(callback) || ts.isFunctionExpression(callback))) {
				found = node;
				return;
			}
		}
		ts.forEachChild(node, find);
	};
	find(file);
	if (!found) return null;
	const callback = (found as ts.CallExpression).arguments[1] as ts.ArrowFunction | ts.FunctionExpression;
	const env = new Env(reader.global);
	reader.expand({ env, k: "fn", node: callback }, [], { asserted: false, bound: null, conditional: false, depth: 0 });
	// A request bound to a name counts when some assertion in the test reads that name.
	const read = new Set<string>();
	const gather = (node: ts.Node): void => {
		if (ts.isCallExpression(node)) {
			const callee = text(node.expression, file);
			if (callee.startsWith("assert.") || callee === "assert") identifiersIn(node, read);
		}
		ts.forEachChild(node, gather);
	};
	gather(callback);
	for (const { bound, index } of reader.pending) {
		const request = reader.requests[index];
		if (request && [...bound].some((name) => read.has(name))) request.asserted = true;
	}
	return { assertions: reader.assertions, requests: reader.requests };
}

/** Does this request's path name this route's path (`:param` segments match any one segment)? */
export function pathMatchesRoute(path: string, routePath: string): boolean {
	const clean = path
		.split(/[?#]/)[0]
		?.replace(new RegExp(`^${UNKNOWN}+(?=/)`), "")
		.replace(/\/$/, "") as string;
	const want = routePath.replace(/\/$/, "").split("/");
	const have = clean.split("/");
	if (want.length !== have.length) return false;
	return want.every((part, index) => {
		const piece = have[index] as string;
		return part.startsWith(":") ? piece !== "" : part === piece;
	});
}

/** True when the named test sends and asserts a request to this route (`AS POST /oauth/token`). */
export function sendsAssertedRequest(source: string, name: string, route: string): boolean {
	const [, method, path] = route.split(" ");
	if (!(method && path)) return false;
	const found = requestsInTest(source, name);
	return !!found?.requests.some((request) => request.asserted && request.method === method && pathMatchesRoute(request.path, path));
}

/** True when some `assert.*` call in the named test contains this text (whitespace collapsed). */
export function testAssertsText(source: string, name: string, snippet: string): boolean {
	const wanted = snippet.replace(/\s+/g, " ");
	return !!requestsInTest(source, name)?.assertions.some((assertion) => assertion.includes(wanted));
}
