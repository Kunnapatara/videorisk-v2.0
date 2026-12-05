export class UnsafePolicyFormulaError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'UnsafePolicyFormulaError';
    Object.setPrototypeOf(this, UnsafePolicyFormulaError.prototype);
  }
}

export const CATEGORY_FORMULA_VARIABLES = [
  'reusedContentRatio',
  'hasSlideshowPattern',
  'yppSignalsCount',
  'videoAudioHighCount',
  'videoAudioWarningCount',
  'advertiserHighCount',
  'advertiserWarningCount',
  'repeatedSegmentSignalsCount',
  'thirdPartyFootageDeclared',
] as const;

export type CategoryFormulaVariableName = (typeof CATEGORY_FORMULA_VARIABLES)[number];

export type CategoryFormulaVariables = Record<CategoryFormulaVariableName, number | boolean>;

const ALLOWED_VARIABLES_SET = new Set<string>(CATEGORY_FORMULA_VARIABLES);
const ALLOWED_FUNCTIONS_SET = new Set<string>(['min', 'max', 'round', 'floor', 'ceil', 'abs']);

const MAX_FORMULA_LENGTH = 512;
const MAX_TOKENS = 200;
const MAX_AST_DEPTH = 32;

type TokenType =
  | 'NUMBER'
  | 'IDENT'
  | 'OP'
  | 'PAREN_OPEN'
  | 'PAREN_CLOSE'
  | 'QUESTION'
  | 'COLON'
  | 'COMMA'
  | 'EOF';

interface Token {
  type: TokenType;
  value: string;
}

type AstValue = number | boolean;

type AstNode =
  | { kind: 'literal'; value: number | boolean }
  | { kind: 'ident'; name: string }
  | { kind: 'unary'; op: '!' | '-' | '+'; operand: AstNode }
  | { kind: 'binary'; op: string; left: AstNode; right: AstNode }
  | { kind: 'ternary'; cond: AstNode; whenTrue: AstNode; whenFalse: AstNode }
  | { kind: 'call'; fn: string; args: AstNode[] };

function tokenizeFormula(formula: string): Token[] {
  if (typeof formula !== 'string') {
    throw new UnsafePolicyFormulaError('Policy category scoring formula must be a string.');
  }
  const trimmed = formula.trim();
  if (!trimmed) {
    throw new UnsafePolicyFormulaError('Policy category scoring formula must not be empty.');
  }
  if (trimmed.length > MAX_FORMULA_LENGTH) {
    throw new UnsafePolicyFormulaError(
      `Policy category scoring formula exceeds max length (${MAX_FORMULA_LENGTH} chars).`
    );
  }

  const tokens: Token[] = [];
  let i = 0;

  while (i < trimmed.length) {
    const ch = trimmed[i];
    if (/\s/.test(ch)) {
      i++;
      continue;
    }

    // Reject property/bracket access or quotes/semicolons immediately
    if (ch === '.' || ch === '[' || ch === ']' || ch === ';' || ch === '"' || ch === "'" || ch === '`') {
      throw new UnsafePolicyFormulaError(`Disallowed syntax token '${ch}' in policy scoring formula.`);
    }

    // Number literal
    if (/\d/.test(ch)) {
      let end = i + 1;
      let sawDot = false;
      while (end < trimmed.length) {
        const c = trimmed[end];
        if (/\d/.test(c)) {
          end++;
        } else if (c === '.' && !sawDot && end + 1 < trimmed.length && /\d/.test(trimmed[end + 1])) {
          sawDot = true;
          end++;
        } else {
          break;
        }
      }
      const numStr = trimmed.slice(i, end);
      const parsed = Number(numStr);
      if (!Number.isFinite(parsed)) {
        throw new UnsafePolicyFormulaError(`Invalid numeric literal '${numStr}' in policy scoring formula.`);
      }
      tokens.push({ type: 'NUMBER', value: numStr });
      i = end;
      continue;
    }

    // Identifier
    if (/[a-zA-Z_]/.test(ch)) {
      let end = i + 1;
      while (end < trimmed.length && /[a-zA-Z0-9_]/.test(trimmed[end])) {
        end++;
      }
      const ident = trimmed.slice(i, end);
      tokens.push({ type: 'IDENT', value: ident });
      i = end;
      continue;
    }

    // Multi-char operators
    const three = trimmed.slice(i, i + 3);
    if (three === '===' || three === '!==') {
      tokens.push({ type: 'OP', value: three });
      i += 3;
      continue;
    }

    const two = trimmed.slice(i, i + 2);
    if (two === '>=' || two === '<=' || two === '==' || two === '!=' || two === '&&' || two === '||') {
      tokens.push({ type: 'OP', value: two });
      i += 2;
      continue;
    }

    if (ch === '(') {
      tokens.push({ type: 'PAREN_OPEN', value: ch });
      i++;
      continue;
    }
    if (ch === ')') {
      tokens.push({ type: 'PAREN_CLOSE', value: ch });
      i++;
      continue;
    }
    if (ch === '?') {
      tokens.push({ type: 'QUESTION', value: ch });
      i++;
      continue;
    }
    if (ch === ':') {
      tokens.push({ type: 'COLON', value: ch });
      i++;
      continue;
    }
    if (ch === ',') {
      tokens.push({ type: 'COMMA', value: ch });
      i++;
      continue;
    }
    if (ch === '+' || ch === '-' || ch === '*' || ch === '/' || ch === '%' || ch === '>' || ch === '<' || ch === '!') {
      tokens.push({ type: 'OP', value: ch });
      i++;
      continue;
    }

    throw new UnsafePolicyFormulaError(`Unsupported character '${ch}' in policy scoring formula.`);
  }

  if (tokens.length > MAX_TOKENS) {
    throw new UnsafePolicyFormulaError(`Policy scoring formula exceeds token limit (${MAX_TOKENS}).`);
  }

  tokens.push({ type: 'EOF', value: '' });
  return tokens;
}

class FormulaParser {
  private pos = 0;

  constructor(private readonly tokens: Token[]) {}

  private peek(): Token {
    return this.tokens[this.pos] || { type: 'EOF', value: '' };
  }

  private consume(): Token {
    const tok = this.peek();
    this.pos++;
    return tok;
  }

  public parse(): AstNode {
    const node = this.parseTernary(0);
    if (this.peek().type !== 'EOF') {
      throw new UnsafePolicyFormulaError(
        `Unexpected trailing token '${this.peek().value}' in policy scoring formula.`
      );
    }
    return node;
  }

  private assertDepth(depth: number): void {
    if (depth > MAX_AST_DEPTH) {
      throw new UnsafePolicyFormulaError('Policy scoring formula exceeds maximum expression nesting depth.');
    }
  }

  private parseTernary(depth: number): AstNode {
    this.assertDepth(depth);
    const cond = this.parseLogicalOr(depth + 1);
    if (this.peek().type === 'QUESTION') {
      this.consume();
      const whenTrue = this.parseTernary(depth + 1);
      if (this.peek().type !== 'COLON') {
        throw new UnsafePolicyFormulaError('Expected ":" in ternary conditional expression.');
      }
      this.consume();
      const whenFalse = this.parseTernary(depth + 1);
      return { kind: 'ternary', cond, whenTrue, whenFalse };
    }
    return cond;
  }

  private parseLogicalOr(depth: number): AstNode {
    this.assertDepth(depth);
    let left = this.parseLogicalAnd(depth + 1);
    while (this.peek().type === 'OP' && this.peek().value === '||') {
      const op = this.consume().value;
      const right = this.parseLogicalAnd(depth + 1);
      left = { kind: 'binary', op, left, right };
    }
    return left;
  }

  private parseLogicalAnd(depth: number): AstNode {
    this.assertDepth(depth);
    let left = this.parseEquality(depth + 1);
    while (this.peek().type === 'OP' && this.peek().value === '&&') {
      const op = this.consume().value;
      const right = this.parseEquality(depth + 1);
      left = { kind: 'binary', op, left, right };
    }
    return left;
  }

  private parseEquality(depth: number): AstNode {
    this.assertDepth(depth);
    let left = this.parseRelational(depth + 1);
    while (
      this.peek().type === 'OP' &&
      (this.peek().value === '==' ||
        this.peek().value === '!=' ||
        this.peek().value === '===' ||
        this.peek().value === '!==')
    ) {
      const op = this.consume().value;
      const right = this.parseRelational(depth + 1);
      left = { kind: 'binary', op, left, right };
    }
    return left;
  }

  private parseRelational(depth: number): AstNode {
    this.assertDepth(depth);
    let left = this.parseAdditive(depth + 1);
    while (
      this.peek().type === 'OP' &&
      (this.peek().value === '>' ||
        this.peek().value === '<' ||
        this.peek().value === '>=' ||
        this.peek().value === '<=')
    ) {
      const op = this.consume().value;
      const right = this.parseAdditive(depth + 1);
      left = { kind: 'binary', op, left, right };
    }
    return left;
  }

  private parseAdditive(depth: number): AstNode {
    this.assertDepth(depth);
    let left = this.parseMultiplicative(depth + 1);
    while (this.peek().type === 'OP' && (this.peek().value === '+' || this.peek().value === '-')) {
      const op = this.consume().value;
      const right = this.parseMultiplicative(depth + 1);
      left = { kind: 'binary', op, left, right };
    }
    return left;
  }

  private parseMultiplicative(depth: number): AstNode {
    this.assertDepth(depth);
    let left = this.parseUnary(depth + 1);
    while (
      this.peek().type === 'OP' &&
      (this.peek().value === '*' || this.peek().value === '/' || this.peek().value === '%')
    ) {
      const op = this.consume().value;
      const right = this.parseUnary(depth + 1);
      left = { kind: 'binary', op, left, right };
    }
    return left;
  }

  private parseUnary(depth: number): AstNode {
    this.assertDepth(depth);
    if (
      this.peek().type === 'OP' &&
      (this.peek().value === '!' || this.peek().value === '-' || this.peek().value === '+')
    ) {
      const op = this.consume().value as '!' | '-' | '+';
      const operand = this.parseUnary(depth + 1);
      return { kind: 'unary', op, operand };
    }
    return this.parsePrimary(depth + 1);
  }

  private parsePrimary(depth: number): AstNode {
    this.assertDepth(depth);
    const tok = this.peek();

    if (tok.type === 'NUMBER') {
      this.consume();
      return { kind: 'literal', value: Number(tok.value) };
    }

    if (tok.type === 'IDENT') {
      this.consume();
      if (tok.value === 'true') return { kind: 'literal', value: true };
      if (tok.value === 'false') return { kind: 'literal', value: false };

      if (this.peek().type === 'PAREN_OPEN') {
        if (!ALLOWED_FUNCTIONS_SET.has(tok.value)) {
          throw new UnsafePolicyFormulaError(
            `Disallowed function '${tok.value}' in policy scoring formula.`
          );
        }
        this.consume(); // '('
        const args: AstNode[] = [];
        if (this.peek().type !== 'PAREN_CLOSE') {
          args.push(this.parseTernary(depth + 1));
          while (this.peek().type === 'COMMA') {
            this.consume();
            args.push(this.parseTernary(depth + 1));
          }
        }
        if (this.peek().type !== 'PAREN_CLOSE') {
          throw new UnsafePolicyFormulaError(`Expected ")" closing call to '${tok.value}'.`);
        }
        this.consume();
        if (args.length === 0) {
          throw new UnsafePolicyFormulaError(`Function '${tok.value}' requires at least 1 argument.`);
        }
        if ((tok.value === 'round' || tok.value === 'floor' || tok.value === 'ceil' || tok.value === 'abs') && args.length !== 1) {
          throw new UnsafePolicyFormulaError(`Function '${tok.value}' requires exactly 1 argument.`);
        }
        return { kind: 'call', fn: tok.value, args };
      }

      if (!ALLOWED_VARIABLES_SET.has(tok.value)) {
        throw new UnsafePolicyFormulaError(
          `Unknown or disallowed variable '${tok.value}' in policy scoring formula.`
        );
      }
      return { kind: 'ident', name: tok.value };
    }

    if (tok.type === 'PAREN_OPEN') {
      this.consume();
      const expr = this.parseTernary(depth + 1);
      if (this.peek().type !== 'PAREN_CLOSE') {
        throw new UnsafePolicyFormulaError('Unclosed "(" in policy scoring formula.');
      }
      this.consume();
      return expr;
    }

    throw new UnsafePolicyFormulaError(
      `Unexpected token '${tok.value || tok.type}' in policy scoring formula.`
    );
  }
}

function toNumeric(val: AstValue, context: string): number {
  if (typeof val === 'number') {
    if (!Number.isFinite(val)) {
      throw new UnsafePolicyFormulaError(`Non-finite numeric value encountered in ${context}.`);
    }
    return val;
  }
  return val ? 1 : 0;
}

function evaluateAst(node: AstNode, variables: CategoryFormulaVariables): AstValue {
  switch (node.kind) {
    case 'literal':
      return node.value;

    case 'ident': {
      if (!Object.prototype.hasOwnProperty.call(variables, node.name)) {
        throw new UnsafePolicyFormulaError(`Missing runtime variable '${node.name}'.`);
      }
      return variables[node.name as CategoryFormulaVariableName];
    }

    case 'unary': {
      const val = evaluateAst(node.operand, variables);
      if (node.op === '!') return !Boolean(val);
      const num = toNumeric(val, `unary ${node.op}`);
      return node.op === '-' ? -num : num;
    }

    case 'ternary': {
      const cond = evaluateAst(node.cond, variables);
      return Boolean(cond)
        ? evaluateAst(node.whenTrue, variables)
        : evaluateAst(node.whenFalse, variables);
    }

    case 'binary': {
      if (node.op === '&&') {
        const l = evaluateAst(node.left, variables);
        return Boolean(l) ? evaluateAst(node.right, variables) : false;
      }
      if (node.op === '||') {
        const l = evaluateAst(node.left, variables);
        return Boolean(l) ? true : evaluateAst(node.right, variables);
      }

      const lVal = evaluateAst(node.left, variables);
      const rVal = evaluateAst(node.right, variables);

      switch (node.op) {
        case '+':
          return toNumeric(lVal, 'addition') + toNumeric(rVal, 'addition');
        case '-':
          return toNumeric(lVal, 'subtraction') - toNumeric(rVal, 'subtraction');
        case '*':
          return toNumeric(lVal, 'multiplication') * toNumeric(rVal, 'multiplication');
        case '/': {
          const denom = toNumeric(rVal, 'division');
          if (denom === 0) {
            throw new UnsafePolicyFormulaError('Division by zero in policy scoring formula.');
          }
          return toNumeric(lVal, 'division') / denom;
        }
        case '%': {
          const denom = toNumeric(rVal, 'modulo');
          if (denom === 0) {
            throw new UnsafePolicyFormulaError('Modulo by zero in policy scoring formula.');
          }
          return toNumeric(lVal, 'modulo') % denom;
        }
        case '>':
          return toNumeric(lVal, 'comparison') > toNumeric(rVal, 'comparison');
        case '<':
          return toNumeric(lVal, 'comparison') < toNumeric(rVal, 'comparison');
        case '>=':
          return toNumeric(lVal, 'comparison') >= toNumeric(rVal, 'comparison');
        case '<=':
          return toNumeric(lVal, 'comparison') <= toNumeric(rVal, 'comparison');
        case '==':
          return lVal == rVal;
        case '!=':
          return lVal != rVal;
        case '===':
          return lVal === rVal;
        case '!==':
          return lVal !== rVal;
        default:
          throw new UnsafePolicyFormulaError(`Unsupported operator '${node.op}'.`);
      }
    }

    case 'call': {
      const evaluatedArgs = node.args.map((arg) => toNumeric(evaluateAst(arg, variables), `${node.fn}()`));
      switch (node.fn) {
        case 'min':
          return Math.min(...evaluatedArgs);
        case 'max':
          return Math.max(...evaluatedArgs);
        case 'round':
          return Math.round(evaluatedArgs[0]);
        case 'floor':
          return Math.floor(evaluatedArgs[0]);
        case 'ceil':
          return Math.ceil(evaluatedArgs[0]);
        case 'abs':
          return Math.abs(evaluatedArgs[0]);
        default:
          throw new UnsafePolicyFormulaError(`Disallowed function '${node.fn}'.`);
      }
    }
  }
}

export function evaluateSafeCategoryFormula(
  formula: string,
  variables: CategoryFormulaVariables
): number {
  const tokens = tokenizeFormula(formula);
  const ast = new FormulaParser(tokens).parse();
  const raw = evaluateAst(ast, variables);
  const numeric = toNumeric(raw, 'formula result');
  if (!Number.isFinite(numeric)) {
    throw new UnsafePolicyFormulaError('Policy category scoring formula produced a non-finite result.');
  }
  return Math.min(100, Math.max(0, numeric));
}

export function validateSafeCategoryFormula(formula: string): { valid: boolean; error?: string } {
  try {
    const sampleZero: CategoryFormulaVariables = {
      reusedContentRatio: 0,
      hasSlideshowPattern: false,
      yppSignalsCount: 0,
      videoAudioHighCount: 0,
      videoAudioWarningCount: 0,
      advertiserHighCount: 0,
      advertiserWarningCount: 0,
      repeatedSegmentSignalsCount: 0,
      thirdPartyFootageDeclared: false,
    };
    const sampleActive: CategoryFormulaVariables = {
      reusedContentRatio: 30,
      hasSlideshowPattern: true,
      yppSignalsCount: 2,
      videoAudioHighCount: 1,
      videoAudioWarningCount: 2,
      advertiserHighCount: 1,
      advertiserWarningCount: 2,
      repeatedSegmentSignalsCount: 1,
      thirdPartyFootageDeclared: true,
    };
    evaluateSafeCategoryFormula(formula, sampleZero);
    evaluateSafeCategoryFormula(formula, sampleActive);
    return { valid: true };
  } catch (err: any) {
    return { valid: false, error: err?.message || 'Invalid policy scoring formula.' };
  }
}
