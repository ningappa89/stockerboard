/* Safe, zero-eval AST query engine for Research Studio & Market Explorer (Item 9).
 * Supports AND / OR / NOT, parentheses, numeric & cross-field comparisons,
 * BETWEEN, IN (...), IS NULL / IS NOT NULL — strictly fail-closed on null values.
 */
(function (root) {
  'use strict';

  const ALLOWED_FIELDS = new Set([
    'symbol', 'name', 'sector', 'series', 'close', 'change_pct',
    'high_52w', 'low_52w', 'offset_from_high_pct', 'sessions_available',
    'history_basis', 'adv20_cr', 'adv50_cr', 'vol_mult_20',
    'rs_pct', 'rs_vs_nifty50_pct', 'rs_vs_nifty500_pct',
    'atr14_pct', 'adr20_pct', 'sma50_dist_pct', 'sma200_dist_pct',
    'trend_score', 'pe', 'pb', 'roe', 'roce', 'mcap_cr', 'debt_to_equity',
    'deliv_pct_20d', 'promoter_pct', 'fii_pct', 'dii_pct',
    'surveillance_label', 'analytics_status', 'adv_value_basis', 'adv50_value_basis',
    'promoter_change_pp', 'fii_change_pp', 'dii_change_pp', 'mutual_fund_pct',
    'mutual_fund_change_pp', 'promoter_pledged_pct', 'ownership_period', 'ownership_status',
    'surveillance_status', 'industry', 'basic_industry', 'official_adv5_cr',
    'return_5_session_pct', 'return_20_session_pct', 'return_60_session_pct', 'sma20_dist_pct',
  ]);

  function tokenize(input) {
    const src = String(input || '');
    const tokens = [];
    let i = 0;
    while (i < src.length) {
      const ch = src[i];
      if (/\s/.test(ch)) { i += 1; continue; }
      if (ch === '(' || ch === ')' || ch === ',') {
        tokens.push({ type: ch, value: ch, pos: i }); i += 1; continue;
      }
      const two = src.slice(i, i + 2);
      if (two === '>=' || two === '<=' || two === '!=' || two === '<>') {
        tokens.push({ type: 'OP', value: two === '<>' ? '!=' : two, pos: i }); i += 2; continue;
      }
      if (ch === '>' || ch === '<' || ch === '=') {
        tokens.push({ type: 'OP', value: ch, pos: i }); i += 1; continue;
      }
      if (ch === '"' || ch === "'") {
        const quote = ch;
        let j = i + 1;
        let str = '';
        while (j < src.length && src[j] !== quote) {
          if (src[j] === '\\' && j + 1 < src.length) { str += src[j + 1]; j += 2; }
          else { str += src[j]; j += 1; }
        }
        if (j >= src.length) throw new SyntaxError(`Unterminated string literal at position ${i}`);
        tokens.push({ type: 'STRING', value: str, pos: i });
        i = j + 1;
        continue;
      }
      if (/[0-9-]/.test(ch) && (ch !== '-' || /[0-9]/.test(src[i + 1] || ''))) {
        let j = i + 1;
        while (j < src.length && /[0-9.]/.test(src[j])) j += 1;
        const num = Number(src.slice(i, j));
        if (!Number.isFinite(num)) throw new SyntaxError(`Invalid number at position ${i}`);
        tokens.push({ type: 'NUMBER', value: num, pos: i });
        i = j;
        continue;
      }
      if (/[A-Za-z_]/.test(ch)) {
        let j = i + 1;
        while (j < src.length && /[A-Za-z0-9_]/.test(src[j])) j += 1;
        const word = src.slice(i, j);
        const upper = word.toUpperCase();
        if (['AND', 'OR', 'NOT', 'BETWEEN', 'IN', 'IS', 'NULL'].includes(upper)) {
          tokens.push({ type: upper, value: upper, pos: i });
        } else {
          tokens.push({ type: 'IDENT', value: word.toLowerCase(), pos: i });
        }
        i = j;
        continue;
      }
      throw new SyntaxError(`Unexpected character '${ch}' at position ${i}`);
    }
    return tokens;
  }

  function parseQuery(input) {
    const trimmed = String(input || '').trim();
    if (!trimmed) return null;
    if (trimmed.length > 2000) throw new SyntaxError('Query exceeds maximum length (2000 chars)');
    const tokens = tokenize(trimmed);
    let pos = 0;

    const peek = () => tokens[pos] || null;
    const consume = (expectedType) => {
      const tok = tokens[pos];
      if (!tok || (expectedType && tok.type !== expectedType)) {
        throw new SyntaxError(`Expected ${expectedType || 'token'} at position ${tok ? tok.pos : 'end'}`);
      }
      pos += 1;
      return tok;
    };

    function parseOr() {
      let node = parseAnd();
      while (peek() && peek().type === 'OR') {
        consume('OR');
        node = { kind: 'OR', left: node, right: parseAnd() };
      }
      return node;
    }

    function parseAnd() {
      let node = parseNot();
      while (peek() && peek().type === 'AND') {
        consume('AND');
        node = { kind: 'AND', left: node, right: parseNot() };
      }
      return node;
    }

    function parseNot() {
      if (peek() && peek().type === 'NOT') {
        consume('NOT');
        return { kind: 'NOT', expr: parseNot() };
      }
      return parsePrimary();
    }

    function parseValue() {
      const tok = peek();
      if (!tok) throw new SyntaxError('Unexpected end of query while parsing value');
      if (tok.type === 'NUMBER') { consume('NUMBER'); return { kind: 'LITERAL', value: tok.value }; }
      if (tok.type === 'STRING') { consume('STRING'); return { kind: 'LITERAL', value: tok.value }; }
      if (tok.type === 'IDENT') {
        consume('IDENT');
        if (!ALLOWED_FIELDS.has(tok.value)) {
          throw new SyntaxError(`Unknown field '${tok.value}' at position ${tok.pos}`);
        }
        return { kind: 'FIELD', name: tok.value };
      }
      throw new SyntaxError(`Expected value or field at position ${tok.pos}`);
    }

    function parsePrimary() {
      const tok = peek();
      if (!tok) throw new SyntaxError('Unexpected end of query');
      if (tok.type === '(') {
        consume('(');
        const inner = parseOr();
        consume(')');
        return inner;
      }
      if (tok.type !== 'IDENT') {
        throw new SyntaxError(`Expected field name at position ${tok.pos}`);
      }
      const fieldTok = consume('IDENT');
      if (!ALLOWED_FIELDS.has(fieldTok.value)) {
        throw new SyntaxError(`Unknown field '${fieldTok.value}' at position ${fieldTok.pos}`);
      }
      const field = { kind: 'FIELD', name: fieldTok.value };
      const next = peek();
      if (!next) throw new SyntaxError(`Incomplete expression for field '${fieldTok.value}'`);

      if (next.type === 'IS') {
        consume('IS');
        let negated = false;
        if (peek() && peek().type === 'NOT') { consume('NOT'); negated = true; }
        consume('NULL');
        return { kind: negated ? 'IS_NOT_NULL' : 'IS_NULL', field };
      }
      if (next.type === 'BETWEEN') {
        consume('BETWEEN');
        const low = parseValue();
        consume('AND');
        const high = parseValue();
        return { kind: 'BETWEEN', field, low, high };
      }
      if (next.type === 'IN') {
        consume('IN');
        consume('(');
        const values = [];
        while (true) {
          const item = consume();
          if (item.type !== 'STRING' && item.type !== 'NUMBER') {
            throw new SyntaxError(`Expected literal in IN(...) at position ${item.pos}`);
          }
          values.push(item.value);
          if (peek() && peek().type === ',') { consume(','); continue; }
          break;
        }
        consume(')');
        return { kind: 'IN', field, values };
      }
      if (next.type === 'OP') {
        const op = consume('OP').value;
        const rhs = parseValue();
        return { kind: 'CMP', op, left: field, right: rhs };
      }
      throw new SyntaxError(`Unexpected operator '${next.value}' at position ${next.pos}`);
    }

    const ast = parseOr();
    if (pos < tokens.length) {
      throw new SyntaxError(`Unexpected token '${tokens[pos].value}' at position ${tokens[pos].pos}`);
    }
    return ast;
  }

  function resolveOperand(node, record) {
    return node.kind === 'FIELD' ? record[node.name] : node.value;
  }

  function evalAst(node, record) {
    if (!node) return true;
    switch (node.kind) {
      case 'AND': return evalAst(node.left, record) && evalAst(node.right, record);
      case 'OR': return evalAst(node.left, record) || evalAst(node.right, record);
      case 'NOT': return !evalAst(node.expr, record);
      case 'IS_NULL': {
        const v = resolveOperand(node.field, record);
        return v === null || v === undefined;
      }
      case 'IS_NOT_NULL': {
        const v = resolveOperand(node.field, record);
        return v !== null && v !== undefined;
      }
      case 'BETWEEN': {
        const v = resolveOperand(node.field, record);
        const lo = resolveOperand(node.low, record);
        const hi = resolveOperand(node.high, record);
        if (typeof v !== 'number' || !Number.isFinite(v) || typeof lo !== 'number' || typeof hi !== 'number') return false;
        return v >= lo && v <= hi;
      }
      case 'IN': {
        const v = resolveOperand(node.field, record);
        if (v === null || v === undefined) return false;
        if (typeof v === 'string') {
          const lv = v.toLowerCase();
          return node.values.some((x) => typeof x === 'string' && x.toLowerCase() === lv);
        }
        return node.values.includes(v);
      }
      case 'CMP': {
        const a = resolveOperand(node.left, record);
        const b = resolveOperand(node.right, record);
        if (a === null || a === undefined || b === null || b === undefined) return false; // Fail-closed on null
        if (typeof a === 'number' && typeof b === 'number') {
          if (!Number.isFinite(a) || !Number.isFinite(b)) return false;
          if (node.op === '>') return a > b;
          if (node.op === '>=') return a >= b;
          if (node.op === '<') return a < b;
          if (node.op === '<=') return a <= b;
          if (node.op === '=') return a === b;
          if (node.op === '!=') return a !== b;
          return false;
        }
        const sa = String(a).toLowerCase();
        const sb = String(b).toLowerCase();
        if (node.op === '=') return sa === sb;
        if (node.op === '!=') return sa !== sb;
        return false;
      }
      default:
        return false;
    }
  }

  function compileQuery(input) {
    const ast = parseQuery(input);
    const fields = new Set();
    function collect(node) {
      if (!node || typeof node !== 'object') return;
      if (node.kind === 'FIELD') fields.add(node.name);
      else Object.values(node).forEach(collect);
    }
    collect(ast);
    return {
      query: String(input || '').trim(),
      ast,
      fields: [...fields],
      predicate: (record) => evalAst(ast, record),
    };
  }

  const SCREENS_STORAGE_KEY = 'stockerboard_studio_screens_v1';

  function loadSavedScreens(storage) {
    const store = storage || (typeof localStorage !== 'undefined' ? localStorage : null);
    if (!store) return [];
    try {
      const parsed = JSON.parse(store.getItem(SCREENS_STORAGE_KEY) || '[]');
      if (!Array.isArray(parsed)) return [];
      return parsed.filter((s) => s && typeof s.name === 'string' && typeof s.query === 'string');
    } catch (_e) {
      return [];
    }
  }

  function saveScreen(screen, storage) {
    const store = storage || (typeof localStorage !== 'undefined' ? localStorage : null);
    if (!store) return [];
    const name = String(screen?.name || '').trim().slice(0, 80);
    if (!name) throw new Error('Screen name is required');
    const compiled = compileQuery(screen.query || '');
    const list = loadSavedScreens(store).filter((s) => s.name !== name);
    list.unshift({
      name,
      query: compiled.query,
      layout: [1, 2, 4].includes(screen.layout) ? screen.layout : 2,
      panes: Array.isArray(screen.panes) ? screen.panes.slice(0, 4).map((x) => String(x || '').toUpperCase()) : [],
      savedAt: new Date().toISOString(),
    });
    const bounded = list.slice(0, 50);
    store.setItem(SCREENS_STORAGE_KEY, JSON.stringify(bounded));
    return bounded;
  }

  function deleteScreen(name, storage) {
    const store = storage || (typeof localStorage !== 'undefined' ? localStorage : null);
    if (!store) return [];
    const target = String(name || '').trim();
    if (!target) return loadSavedScreens(store);
    const remaining = loadSavedScreens(store).filter((s) => s.name !== target);
    store.setItem(SCREENS_STORAGE_KEY, JSON.stringify(remaining));
    return remaining;
  }

  function _evalSingleRule(record, field, op, target, label) {
    const actual = record ? record[field] : undefined;
    const missing = actual === null || actual === undefined || (typeof actual === 'number' && !Number.isFinite(actual));
    if (op === 'IS NULL') {
      return { field, label: label || field, op, target: null, actual: missing ? null : actual, status: missing ? 'PASS' : 'FAIL', gap: null };
    }
    if (op === 'IS NOT NULL') {
      return { field, label: label || field, op, target: null, actual: missing ? null : actual, status: missing ? 'FAIL' : 'PASS', gap: null };
    }
    if (missing) {
      return { field, label: label || field, op, target, actual: null, status: 'MISSING_DATA', gap: null };
    }
    let ok = false;
    let gap = null;
    if (typeof actual === 'number' && typeof target === 'number' && Number.isFinite(target)) {
      if (op === '>') ok = actual > target;
      else if (op === '>=') ok = actual >= target;
      else if (op === '<') ok = actual < target;
      else if (op === '<=') ok = actual <= target;
      else if (op === '=') ok = actual === target;
      else if (op === '!=') ok = actual !== target;
      gap = Number((actual - target).toFixed(2));
    } else {
      const sa = String(actual).toLowerCase();
      const sb = String(target).toLowerCase();
      if (op === '=') ok = sa === sb;
      else if (op === '!=') ok = sa !== sb;
    }
    return { field, label: label || field, op, target, actual, status: ok ? 'PASS' : 'FAIL', gap };
  }

  function evaluateRuleBreakdown(record, rulesOrQuery) {
    let tuples = [];
    if (Array.isArray(rulesOrQuery)) {
      tuples = rulesOrQuery;
    } else if (typeof rulesOrQuery === 'string' && rulesOrQuery.trim()) {
      const ast = parseQuery(rulesOrQuery);
      const flattenAnd = (node) => {
        if (!node) return [];
        if (node.kind === 'AND') return [...flattenAnd(node.left), ...flattenAnd(node.right)];
        if (node.kind === 'CMP' && node.left.kind === 'FIELD' && node.right.kind === 'LITERAL') {
          return [[node.left.name, node.op, node.right.value, node.left.name]];
        }
        if (node.kind === 'IS_NULL' && node.field.kind === 'FIELD') return [[node.field.name, 'IS NULL', null, node.field.name]];
        if (node.kind === 'IS_NOT_NULL' && node.field.kind === 'FIELD') return [[node.field.name, 'IS NOT NULL', null, node.field.name]];
        throw new SyntaxError('Rule breakdown supports AND-conjunctions of field comparisons only');
      };
      tuples = flattenAnd(ast);
    }
    const rules = tuples.map(([field, op, target, label]) => _evalSingleRule(record, field, op, target, label));
    const missingCount = rules.filter((r) => r.status === 'MISSING_DATA').length;
    const passed = rules.length > 0 && rules.every((r) => r.status === 'PASS');
    return { passed, missingCount, rules };
  }

  function computeScreenDiff(prevSymbols, currSymbols) {
    const prevSet = new Set((Array.isArray(prevSymbols) ? prevSymbols : []).map((s) => String(s || '').toUpperCase()).filter(Boolean));
    const currSet = new Set((Array.isArray(currSymbols) ? currSymbols : []).map((s) => String(s || '').toUpperCase()).filter(Boolean));
    const entered = [...currSet].filter((s) => !prevSet.has(s)).sort();
    const exited = [...prevSet].filter((s) => !currSet.has(s)).sort();
    let unchangedCount = 0;
    for (const s of currSet) if (prevSet.has(s)) unchangedCount += 1;
    return { entered, exited, unchangedCount };
  }

  const api = {
    ALLOWED_FIELDS: Array.from(ALLOWED_FIELDS),
    SCREENS_STORAGE_KEY,
    tokenize,
    parseQuery,
    evalAst,
    compileQuery,
    evaluateRuleBreakdown,
    computeScreenDiff,
    loadSavedScreens,
    saveScreen,
    deleteScreen,
  };

  root.StockerboardQueryEngine = api;
  if (typeof module !== 'undefined' && module.exports) {
    module.exports = api;
  }
})(typeof window !== 'undefined' ? window : globalThis);
