// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * Which requests a named test sends, read from its source: the route a proof test claims to exercise.
 *
 * This is a lint over honestly written tests, not a proof. Test code written to fool it can (a `const` read only in an
 * assertion message or a short-circuit, a response mutated before it is asserted), and the walker does not try to stop
 * that. The proof of whose data comes back is the replay harness and the executed two-person tests, not this ratchet.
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
 * over literal arrays and `??` / `?:` defaults are followed. A request counts only as a plain call: no `?.` in its
 * callee or receiver, not inside a promise callback, its result bound with `const` (never `let` or `var`, which a later
 * line may rebind), and read by an assertion through that same binding. An assertion on a namesake in another scope, an
 * answer asserted inline, and a request nested in the arguments of the bound call do not count.
 *
 * Fail closed: a request counts only where the walk can prove it runs. That is straight-line code: the top level of the
 * test body, the body of a function it calls there, a branch whose condition it can evaluate to one value, a loop or
 * array callback (`.map`, `.forEach`, `.filter`, `.flatMap`) over an array literal with at least one item (the body is
 * read once per item, so each read sees one value), the first call of `.some`, `.every`, `.find`, `.findIndex`, and a
 * callback its caller runs once (`test`, `it`, `new Promise`, an immediately invoked function). Anything else may not
 * run and is not cited: a branch on a condition it cannot evaluate, the right side of `&&`, `||` and `??` it cannot decide, a loop over a list it cannot see or an empty one, a `catch`, a `switch`
 * case, a callback handed to a function it does not know, and every statement after one that may return, throw, break
 * or continue. The method and the path must each resolve to one value; a name that two branches might have set is not
 * one value. An assignment in code that may not run makes the name unknown from then on, and so does a mutation of an
 * array (`push`, `splice`, an element or `length` write); an assertion counts only where it is proven to run too.
 *
 * What it does not follow: a path built by a function it cannot read (another file, a computed key), or a loop over a
 * list it cannot see. Those requests are not found, so a proof that relies on them fails loudly instead of passing.
 * It does not see an array changed by a function it passes the array to.
 */

import ts from "typescript";

type Val =
	| { k: "str"; s: string }
	| { k: "bool"; b: boolean }
	| { k: "undef" }
	| { k: "opaque" }
	| { k: "obj"; props: Map<string, Alts> }
	| { k: "arr"; items: Alts[]; tainted?: boolean }
	| { k: "fn"; node: ts.FunctionLikeDeclaration; env: Env };
type Alts = Val[];

const UNKNOWN = "\u0000";
const OPAQUE: Alts = [{ k: "opaque" }];
const MAX_ALTS = 8;
const MAX_DEPTH = 5;

class Env {
	private readonly vars = new Map<string, Alts>();
	/** Where each name of this scope is declared, so an assertion reads the binding a request was bound to and not a namesake. */
	private readonly decls = new Map<string, ts.Node>();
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
	/** Record where a name is declared in this scope. */
	setDecl(name: string, at: ts.Node): void {
		this.decls.set(name, at);
	}
	/** The declaration a name resolves to from here, or undefined when the walk never saw it declared. */
	declOf(name: string): ts.Node | undefined {
		if (this.vars.has(name)) return this.decls.get(name);
		return this.parent?.declOf(name);
	}
	/** Give an existing name a new value where it is declared. */
	assign(name: string, value: Alts): boolean {
		if (this.vars.has(name)) {
			this.vars.set(name, value);
			return true;
		}
		return this.parent?.assign(name, value) ?? false;
	}
}

/** What the walk knows about where it is: which `const` the answer is bound to, and whether this code is proven to run. */
interface Ctx {
	/** The `const` declarations an assertion must read to credit the request `boundCall`. */
	bound: Set<ts.Node> | null;
	/** The call whose answer is the initializer of a `const`: the only request `bound` may credit. */
	boundCall: ts.Node | null;
	/** False in code that may not run: it sends nothing the walk may cite, and an assignment there makes a name unknown. */
	certain: boolean;
	depth: number;
}

/**
 * Callees that call the function they are given once, when the call itself runs: the test's own wrapper. A promise
 * callback (`.then`, `.catch`, `.finally`) runs later, or not at all, and an `assert.rejects` or `assert.throws`
 * callback is a request that must fail: neither is a request whose answer is asserted.
 */
const RUNS_ONCE = /(?:^|\.)(?:test|it)$/;
/** Callees that call it once for each item of the array they are called on. */
const RUNS_PER_ITEM = /(?:^|\.)(?:map|forEach|filter|flatMap)$/;
/** Callees that call it for the first item for certain, and for the rest only until they have an answer. */
const RUNS_FOR_FIRST_ITEM = /(?:^|\.)(?:some|every|find|findIndex)$/;
/** Array methods that change the array they are called on. */
const MUTATES_ARRAY = /\.(?:push|pop|shift|unshift|splice|sort|reverse|fill|copyWithin)$/;
/** The most items of an array literal that a loop or callback is read for. */
const MAX_ITEMS = 16;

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
			env.setDecl(declaration.name.text, declaration.name);
			const initializer = declaration.initializer;
			if (initializer && (ts.isArrowFunction(initializer) || ts.isFunctionExpression(initializer))) {
				env.set(declaration.name.text, [{ env, k: "fn", node: initializer }]);
			} else {
				env.set(declaration.name.text, initializer ? this.ev(initializer, env) : OPAQUE);
			}
		}
	}

	private bindOpaque(name: ts.BindingName, env: Env): void {
		if (ts.isIdentifier(name)) {
			env.set(name.text, OPAQUE);
			env.setDecl(name.text, name);
		} else for (const element of name.elements) if (ts.isBindingElement(element)) this.bindOpaque(element.name, env);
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
			env.setDecl(param.name.text, param.name);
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
		this.walk(node, env, { ...ctx, certain: ctx.certain && flags.size === 1 });
	}

	/** Walk statements in order. Once one may leave early (return, throw, break, continue) the rest is not proven to run. */
	private statements(list: readonly ts.Statement[], env: Env, ctx: Ctx): void {
		let current = ctx;
		for (const statement of list) {
			this.walk(statement, env, current);
			if (ts.isReturnStatement(statement) || ts.isThrowStatement(statement)) return;
			if (current.certain && mayLeaveEarly(statement, false)) current = { ...current, certain: false };
		}
	}

	/** A function that may run, or not, makes every outer name it assigns unknown. */
	private invalidateAssigned(fn: ts.Node, env: Env): void {
		const visit = (node: ts.Node): void => {
			if (ts.isBinaryExpression(node) && node.operatorToken.kind >= ts.SyntaxKind.FirstAssignment && node.operatorToken.kind <= ts.SyntaxKind.LastAssignment) {
				const target = unwrap(node.left);
				if (ts.isIdentifier(target)) env.assign(target.text, OPAQUE);
				else this.mutate(target, env, true);
			}
			if (ts.isCallExpression(node)) this.taintMutated(node, env);
			ts.forEachChild(node, visit);
		};
		visit(fn);
	}

	/** An array that a call or a write changes is no longer the literal it was made from. */
	private taintMutated(node: ts.CallExpression, env: Env): void {
		const callee = text(node.expression, this.file);
		if (MUTATES_ARRAY.test(callee) && ts.isPropertyAccessExpression(node.expression)) {
			for (const value of this.ev(node.expression.expression, env)) if (value.k === "arr") value.tainted = true;
		}
	}

	/** A write to a property or an element: an object property takes the new value, an array is tainted. */
	private mutate(target: ts.Node, env: Env, unknown: boolean): void {
		if (!(ts.isPropertyAccessExpression(target) || ts.isElementAccessExpression(target))) return;
		for (const value of this.ev(target.expression, env)) {
			if (value.k === "arr") value.tainted = true;
			else if (value.k === "obj" && unknown && ts.isPropertyAccessExpression(target)) value.props.set(target.name.text, OPAQUE);
		}
	}

	/** Collect the requests in a node. */
	walk(node: ts.Node, env: Env, ctx: Ctx): void {
		if (ts.isVariableStatement(node)) {
			const isConst = (node.declarationList.flags & ts.NodeFlags.Const) !== 0;
			for (const declaration of node.declarationList.declarations) {
				const initializer = declaration.initializer;
				if (initializer && !(ts.isArrowFunction(initializer) || ts.isFunctionExpression(initializer))) {
					// Only the call that is itself the initializer of a `const` is bound: not a call inside its arguments, not a
					// `let` or `var` (which a later line may rebind), and not the result of `.then(...)` on a request.
					const call = unwrap(initializer);
					const bound = isConst && ts.isCallExpression(call) ? declarationsIn(declaration.name) : null;
					this.walk(initializer, env, { ...ctx, bound, boundCall: bound ? call : null });
				}
			}
			this.declare(node.declarationList, env);
			return;
		}
		if (ts.isBlock(node)) {
			// A block is a scope: a `const` declared in it is not the name outside it.
			this.statements(node.statements, new Env(env), ctx);
			return;
		}
		if (ts.isForOfStatement(node) && ts.isVariableDeclarationList(node.initializer)) {
			const declaration = node.initializer.declarations[0];
			const known = this.literalItems(node.expression, env);
			this.walk(node.expression, env, ctx);
			if (known && !mayLeaveEarly(node.statement, false)) {
				// Read the body once for each item, so each read sees one value.
				for (const item of known) {
					const inner = new Env(env);
					if (declaration) this.bindLoopVariable(declaration.name, item, inner);
					this.walk(node.statement, inner, ctx);
				}
				return;
			}
			const inner = new Env(env);
			if (declaration) this.bindOpaque(declaration.name, inner);
			this.walk(node.statement, inner, { ...ctx, certain: false });
			return;
		}
		if (ts.isForStatement(node) || ts.isWhileStatement(node) || ts.isDoStatement(node) || ts.isForInStatement(node) || ts.isForOfStatement(node)) {
			ts.forEachChild(node, (child) => this.walk(child, env, { ...ctx, certain: false }));
			return;
		}
		if (ts.isTryStatement(node)) {
			// With a `catch`, an error part way through the `try` skips the rest of it.
			this.walk(node.tryBlock, env, { ...ctx, certain: ctx.certain && !node.catchClause });
			if (node.catchClause) this.walk(node.catchClause, env, { ...ctx, certain: false });
			if (node.finallyBlock) this.walk(node.finallyBlock, env, ctx);
			return;
		}
		if (ts.isCatchClause(node) || ts.isCaseClause(node) || ts.isDefaultClause(node)) {
			ts.forEachChild(node, (child) => this.walk(child, env, { ...ctx, certain: false }));
			return;
		}
		if (ts.isIfStatement(node)) {
			const flags = new Set(this.ev(node.expression, env).flatMap(truthy));
			this.walk(node.expression, env, ctx);
			this.branch(node.thenStatement, flags, true, env, ctx);
			this.branch(node.elseStatement, flags, false, env, ctx);
			// The branch left out is never run, but the one taken may assign names the other would not.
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
					// The right side runs only when the left is undefined: for certain when it always is.
					if (left.some((value) => value.k === "undef" || value.k === "opaque")) {
						this.walk(node.right, env, { ...ctx, certain: ctx.certain && left.every((value) => value.k === "undef") });
					}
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
			// to run it (`.map(...)` on a literal array, an immediately invoked function, `new Promise(...)`) the call
			// below expands it. A declaration is expanded where it is called; any other function that may run later
			// makes the names it assigns unknown.
			if (ts.isFunctionDeclaration(node) && node.name) env.set(node.name.text, [{ env, k: "fn", node }]);
			else this.invalidateAssigned(node, env);
			return;
		}
		if (ts.isNewExpression(node) && text(node.expression, this.file) === "Promise") {
			for (const argument of node.arguments ?? []) {
				const inline = unwrap(argument);
				if (ts.isArrowFunction(inline) || ts.isFunctionExpression(inline)) this.expand({ env, k: "fn", node: inline }, [OPAQUE, OPAQUE], { ...ctx, bound: null, boundCall: null });
				else this.walk(argument, env, { ...ctx, bound: null, boundCall: null });
			}
			return;
		}
		if (ts.isCallExpression(node)) {
			const callee = text(node.expression, this.file);
			const isAssert = callee.startsWith("assert.") || callee === "assert";
			const around = { ...ctx, bound: null, boundCall: null };
			const head = unwrap(node.expression);
			if (ts.isArrowFunction(head) || ts.isFunctionExpression(head)) {
				// An immediately invoked function.
				this.expand({ env, k: "fn", node: head }, node.arguments.map((argument) => this.ev(argument, env)), around);
			} else {
				this.callRequest(node, env, ctx, callee);
				this.walk(node.expression, env, around);
			}
			if (isAssert && ctx.certain) {
				this.assertions.push(text(node, this.file).replace(/\s+/g, " "));
				if (this.assertRange && node.pos >= this.assertRange.pos && node.end <= this.assertRange.end) this.readBy(node, env);
			}
			this.taintMutated(node, env);
			const receiver = ts.isPropertyAccessExpression(node.expression) ? node.expression.expression : null;
			for (const argument of node.arguments) {
				const inline = unwrap(argument);
				if (!(ts.isArrowFunction(inline) || ts.isFunctionExpression(inline))) {
					this.walk(argument, env, around);
					continue;
				}
				const items = RUNS_PER_ITEM.test(callee) || RUNS_FOR_FIRST_ITEM.test(callee) ? (receiver ? this.literalItems(receiver, env) : null) : null;
				if (RUNS_ONCE.test(callee)) {
					this.expand({ env, k: "fn", node: inline }, [OPAQUE, OPAQUE, OPAQUE], around);
				} else if (items) {
					// Each call sees one item. `.some` and its kind may stop after the first.
					for (const item of RUNS_FOR_FIRST_ITEM.test(callee) ? items.slice(0, 1) : items) {
						this.expand({ env, k: "fn", node: inline }, [item, OPAQUE, OPAQUE], around);
					}
					if (RUNS_FOR_FIRST_ITEM.test(callee) && items.length > 1) {
						this.expand({ env, k: "fn", node: inline }, [OPAQUE, OPAQUE, OPAQUE], { ...around, certain: false });
					}
				} else {
					// It may run, so what it assigns is unknown, and what it sends is not cited.
					this.invalidateAssigned(inline, env);
				}
			}
			return;
		}
		if (ts.isSwitchStatement(node)) {
			this.walk(node.expression, env, ctx);
			for (const clause of node.caseBlock.clauses) this.walk(clause, env, { ...ctx, certain: false });
			return;
		}
		ts.forEachChild(node, (child) => this.walk(child, env, ctx));
	}

	/** The items of an array literal this expression is, one entry per item, or null when it is not one the walk can trust. */
	private literalItems(node: ts.Node, env: Env): Alts[] | null {
		const values = this.ev(node, env);
		const [only] = values;
		if (values.length !== 1 || only?.k !== "arr" || only.tainted || only.items.length === 0 || only.items.length > MAX_ITEMS) return null;
		return only.items;
	}

	private bindLoopVariable(name: ts.BindingName, item: Alts, env: Env): void {
		if (ts.isIdentifier(name)) {
			env.set(name.text, item);
			env.setDecl(name.text, name);
		} else this.bindOpaque(name, env);
	}

	/** An assignment gives its target a new value (`p = x`, `p += x`); in code that may not run, an unknown one. */
	private assign(node: ts.BinaryExpression, env: Env, ctx: Ctx): void {
		const op = node.operatorToken.kind;
		const right = this.ev(node.right, env);
		const target = unwrap(node.left);
		const compute = (current: Alts): Alts => {
			if (!ctx.certain) return OPAQUE;
			if (op === ts.SyntaxKind.EqualsToken) return right;
			if (op === ts.SyntaxKind.PlusEqualsToken)
				return uniq(current.flatMap((a) => right.map((b): Val => ({ k: "str", s: (a.k === "str" ? a.s : UNKNOWN) + (b.k === "str" ? b.s : UNKNOWN) }))));
			return OPAQUE;
		};
		if (ts.isIdentifier(target)) {
			env.assign(target.text, compute(env.get(target.text) ?? OPAQUE));
		} else if (ts.isPropertyAccessExpression(target)) {
			for (const value of this.ev(target.expression, env)) {
				if (value.k === "arr") value.tainted = true;
				if (value.k !== "obj") continue;
				value.props.set(target.name.text, compute(value.props.get(target.name.text) ?? [{ k: "undef" }]));
			}
		} else {
			this.mutate(target, env, true);
		}
	}

	private callRequest(node: ts.CallExpression, env: Env, here: Ctx, callee: string): void {
		// A call with `?.` in its callee or receiver may send nothing, and the walk cannot say which.
		if (hasOptionalChain(node)) return;
		const ctx: Ctx = node === here.boundCall ? here : { ...here, bound: null, boundCall: null };
		const record = (method: string, path: string): void => {
			// Code that may not run sends nothing the walk may cite.
			if (!ctx.certain) return;
			this.requests.push({ asserted: false, method, path });
			if (ctx.bound) this.pending.push({ bound: ctx.bound, index: this.requests.length - 1 });
		};
		if (/(?:^|\.)(?:fetch|get|post|as|rs)$/.test(callee)) {
			const [target, init] = node.arguments;
			if (!target) return;
			// The path and the method must each be one value: a name that two branches might have set is not.
			const paths = this.ev(target, env);
			const [path] = paths;
			if (paths.length !== 1 || path?.k !== "str") return;
			let method: string;
			if (/(?:^|\.)post$/.test(callee)) {
				method = "POST";
			} else if (!init) {
				method = "GET";
			} else {
				const options = this.ev(init, env);
				const [only] = options;
				if (options.length !== 1 || only?.k !== "obj") return;
				const given = only.props.get("method");
				if (!given) {
					method = "GET";
				} else {
					const [name] = given;
					if (given.length !== 1 || name?.k !== "str") return;
					method = name.s.toUpperCase();
				}
			}
			record(method, path.s);
			return;
		}
		if (ts.isIdentifier(node.expression)) {
			const target = env.get(node.expression.text) ?? [];
			const [fn] = target;
			if (target.length !== 1 || fn?.k !== "fn") return;
			const before = this.requests.length;
			const args = node.arguments.map((argument) => this.ev(argument, env));
			this.expand(fn, args, ctx);
			if (ctx.bound)
				for (let index = before; index < this.requests.length; index += 1)
					this.pending.push({ bound: ctx.bound, index });
		}
	}

	/** Requests whose answer is bound to names; they count when an assertion reads one of the names. */
	readonly pending: { bound: Set<ts.Node>; index: number }[] = [];
	/** The declarations read by assertions that are proven to run, inside the test's own body. */
	readonly read = new Set<ts.Node>();

	/**
	 * Note the declarations an assertion reads. Each name is resolved where the assertion stands, so a namesake in
	 * another scope, or one declared inside the assertion itself (a callback parameter), is not the name a request was
	 * bound to. A property name (`response.status`) is not a read of a variable.
	 */
	readBy(assertion: ts.Node, env: Env): void {
		const own = new Set<string>();
		const declared = (node: ts.Node): void => {
			if ((ts.isParameter(node) || ts.isVariableDeclaration(node)) && node.name) for (const name of namesIn(node.name)) own.add(name);
			ts.forEachChild(node, declared);
		};
		declared(assertion);
		const visit = (node: ts.Node): void => {
			if (ts.isIdentifier(node) && !own.has(node.text)) {
				const parent = node.parent;
				const isName = (ts.isPropertyAccessExpression(parent) && parent.name === node) || (ts.isPropertyAssignment(parent) && parent.name === node);
				const found = isName ? undefined : env.declOf(node.text);
				if (found) this.read.add(found);
			}
			ts.forEachChild(node, visit);
		};
		visit(assertion);
	}
	/** The test's own body, so an assertion in a helper elsewhere does not credit a name that it happens to share. */
	assertRange: { pos: number; end: number } | null = null;
}

/** Can this statement end the function it is in, or the loop or switch it is in, before its last line? */
function mayLeaveEarly(node: ts.Node, enclosed: boolean): boolean {
	if (ts.isReturnStatement(node) || ts.isThrowStatement(node)) return true;
	if ((ts.isBreakStatement(node) || ts.isContinueStatement(node)) && (!enclosed || node.label)) return true;
	if (ts.isFunctionLike(node) && !ts.isSourceFile(node)) return false;
	const nowEnclosed = enclosed || ts.isIterationStatement(node, false) || ts.isSwitchStatement(node);
	let found = false;
	ts.forEachChild(node, (child) => {
		if (!found && mayLeaveEarly(child, nowEnclosed)) found = true;
	});
	return found;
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

/** The identifiers a binding declares (the nodes, not the names, so two declarations of one name differ). */
function declarationsIn(name: ts.BindingName): Set<ts.Node> {
	const found = new Set<ts.Node>();
	const visit = (binding: ts.BindingName): void => {
		if (ts.isIdentifier(binding)) found.add(binding);
		else for (const element of binding.elements) if (ts.isBindingElement(element)) visit(element.name);
	};
	visit(name);
	return found;
}

/** Does the callee or its receiver use `?.`? A call that may not happen is not a request the test is known to send. */
function hasOptionalChain(call: ts.CallExpression): boolean {
	let current: ts.Node = call;
	while (true) {
		if ((current.flags & ts.NodeFlags.OptionalChain) !== 0) return true;
		if (ts.isCallExpression(current) || ts.isPropertyAccessExpression(current) || ts.isElementAccessExpression(current)) {
			if (current.questionDotToken) return true;
			current = current.expression;
		} else if (ts.isParenthesizedExpression(current) || ts.isNonNullExpression(current) || ts.isAwaitExpression(current) || ts.isAsExpression(current)) {
			current = current.expression;
		} else {
			return false;
		}
	}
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
	reader.assertRange = { end: callback.end, pos: callback.pos };
	reader.expand({ env, k: "fn", node: callback }, [], { bound: null, boundCall: null, certain: true, depth: 0 });
	// A request bound to a name counts when an assertion that is proven to run, in the test's own body, reads that name.
	for (const { bound, index } of reader.pending) {
		const request = reader.requests[index];
		if (request && [...bound].some((declaration) => reader.read.has(declaration))) request.asserted = true;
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
