import { parseSync } from 'oxc-parser'
import { bindingAt, slices, watchedBindings } from './bindings.ts'
import { convertsOperands, isPlainName, isPlainRead, mutationsOf, type NodeMutation } from './mutators.ts'
import { type Node, walk } from './walk.ts'
import { REACHED } from '../session.ts'

/** Name of the global object that instrumented code reads at runtime. */
export const RUNTIME_GLOBAL = '__vitant__'
const functionTypes = new Set(['FunctionDeclaration', 'FunctionExpression', 'ArrowFunctionExpression'])

export interface Position {
  /** 1-based. */
  line: number
  /** 0-based, in UTF-16 code units. */
  column: number
}

export interface Mutant {
  id: number
  site: number
  mutator: string
  replacement: string
  start: number
  end: number
  loc: { start: Position; end: Position }
  /**
   * Whether the unmutated run records if this mutant would have changed a
   * value. An untracked mutant counts as changing behaviour wherever it runs.
   */
  tracked: boolean
  /**
   * For a mutant in a binding that only reading it can make anything of
   * (see `Watched`), the sites that record reads of the bindings it changes.
   */
  reads?: number[]
  /**
   * The same sites, in the order of the declarations, where the bindings can
   * be made again with the mutant on once the module has loaded: a run that
   * reads none of them while the file loads can then be a copy made after it.
   */
  again?: number[]
}

export interface InstrumentResult {
  code: string
  mutants: Mutant[]
  siteCount: number
  /** Sites with no mutants that record reads of a watched binding, numbered after the others. */
  readSites: number
  /** Per watched binding with a read site, by its name in the module. */
  bindings: Map<string, number>
  /** The same, by the names other modules import them by. */
  exports: Map<string, number>
  /** Those of them whose initializers are what they are only while the built-ins they call are (`Watched.builtins`). */
  checked: Set<string>
  /** Mutations that had no position where a runtime switch could be placed. */
  unplaced: number
  /**
   * Per site with mutants, from the first: its outermost function, 0 for
   * code in no function and from 1 for each function in no other, and the
   * nearest site with mutants around it, -1 for none. See `SiteTree`.
   */
  tree: { outer: number[]; parent: number[] }
}

export interface InstrumentOptions {
  /** First site id to assign; ids are global across files. */
  siteBase: number
  /** First mutant id to assign. */
  mutantBase: number
  /** Only keep mutants whose code lies entirely on these 1-based lines. */
  lines?: ReadonlySet<number>
}

/** `loop` sites carry no mutants; they only bound how long a loop may spin. */
type SiteKind = 'loop' | 'expr' | 'block' | 'case'

interface Site {
  kind: SiteKind
  start: number
  end: number
  /** Where the switched region begins for `block` and `case` sites. */
  bodyStart: number
  /** The name an anonymous arrow function takes from where it stands, which it would lose once wrapped. */
  name?: string
  /** Operand ranges when the site is a binary expression whose operands are probed separately. */
  operands?: { left: [number, number]; right: [number, number]; operator: string }
  /**
   * Callee and argument ranges when the site is a call the probe makes
   * itself: of a function that may be a built-in whose result depends on
   * nothing but its arguments. `receiver` is the global the function is a
   * property of.
   */
  call?: { callee: [number, number]; args: [number, number][]; receiver?: string }
  /** The block is the body of a function. */
  functionBody?: boolean
  /**
   * Object range and key, a name or a range, when the site is a property read
   * inside a condition that a mutant replaces. The read goes through a check
   * that it runs no getter.
   */
  read?: { object: [number, number]; key: string | [number, number] }
  /** Whether the site reports an operand that the operator had to convert. */
  guard?: boolean
  /** The name, when the site reads what may be a global inside such a condition. */
  global?: string
  /** Whether evaluating the site inside such a condition counts as something that may have run code. */
  mark?: boolean
  /** Whether only the truthiness of the site's value is observed. */
  test: boolean
  mutations: NodeMutation[]
  children: Site[]
  id: number
  firstMutant: number
  plan?: ProbePlan
  /** Whether the enclosing site's probe decides if this site's mutants changed anything. */
  deferred: boolean
}

/** What a site's probe works out during the unmutated run. */
interface ProbePlan {
  /** Indexes of the site's own mutations whose value the probe computes. */
  own: number[]
  /**
   * Per operand or argument, the mutants below it whose effect this probe
   * carries on. Absent when the probe only looks at the site's own value.
   */
  feeds?: Feed[]
}

interface Feed {
  /** The input is a site that hands over the values its mutants would have produced. */
  shadows: boolean
  /** Mutants that replace the input with a literal. */
  literals: { id: number; text: string }[]
}

function inputsOf(site: Site): [number, number][] {
  if (site.operands) return [site.operands.left, site.operands.right]
  return site.call?.args ?? []
}

function inputSite(site: Site, range: [number, number]): Site | undefined {
  return site.children.find(
    (child) => child.kind === 'expr' && child.start === range[0] && child.end === range[1],
  )
}

const namespaces = new Set(['Math', 'Number', 'Array', 'Object'])

const statementLists = new Set(['Program', 'BlockStatement', 'StaticBlock', 'SwitchCase'])

const wrappers = new Set(['TSAsExpression', 'TSSatisfiesExpression', 'TSNonNullExpression', 'TSTypeAssertion'])

/**
 * Whether evaluating the node itself, apart from its operands, can do nothing
 * but produce a value or throw.
 */
function isTransparent(node: Node, ancestors: readonly Node[]): boolean {
  switch (node.type) {
    case 'ThisExpression':
    case 'LogicalExpression':
    case 'ConditionalExpression':
      return true
    case 'Literal':
      return node.regex === undefined
    case 'TemplateLiteral':
      return node.expressions.length === 0
    case 'UnaryExpression':
      // `typeof` of a name that may be a global cannot go through the check
      // other names get: reading an undeclared one there would throw.
      if (node.operator === 'typeof' && node.argument.type === 'Identifier') {
        return isPlainName(node.argument.name, ancestors)
      }
      return ['!', 'typeof', 'void'].includes(node.operator)
    case 'BinaryExpression':
      return node.operator === '===' || node.operator === '!=='
    case 'ArrayExpression':
      return node.elements.every((element: Node | null) => element !== null && element.type !== 'SpreadElement')
    case 'ObjectExpression':
      return node.properties.every(
        (property: Node) =>
          property.type === 'Property' && property.kind === 'init' && !property.method && !property.computed,
      )
    default:
      return wrappers.has(node.type)
  }
}

/**
 * Whether the node is a member of `import.meta`, at the end of a chain of
 * members. Such a chain is counted as a whole, with no check of each read:
 * Vitest finds `import.meta.env` by its text to turn it into the environment
 * of the worker, and the checks would leave that text in pieces and the
 * module reading Vite's own object.
 */
function isOnImportMeta(node: Node): boolean {
  let object = node
  while (object.type === 'MemberExpression') object = object.object
  return node !== object && object.type === 'MetaProperty' && object.meta.name === 'import'
}

const testParents = new Set([
  'IfStatement',
  'WhileStatement',
  'DoWhileStatement',
  'ForStatement',
  'ConditionalExpression',
])

// `__vitant_is` is `Object.is`, which a test could replace. Shadow lists are
// chains of `{k: mutant, v: value, n: next}` rather than arrays: adding to an
// array goes through whatever a test has put on `Array.prototype`, an
// accessor at an index for one, and an object literal's own properties do not.
const probeHelpers = [
  'function __vitant_is(x,y){return x===y?x!==0||1/x===1/y:x!==x&&y!==y}',
  'function __vitant_plain(v){return v===null||typeof v!=="object"&&typeof v!=="function"}',
  `function __vitant_mark(s){for(;s;s=s.n)${RUNTIME_GLOBAL}.i[s.k]=1}`,
  `function __vitant_markTruthy(s,o){for(;s;s=s.n)if(!s.v!==!o)${RUNTIME_GLOBAL}.i[s.k]=1}`,
  // Counts a read that may have run code: an accessor, a proxy, or a key that
  // had to be converted. Primitives are looked up from their prototype.
  `function __vitant_get(o,k){var R=${RUNTIME_GLOBAL};if(R.a<0){if(!__vitant_plain(k))R.v++;else if(o!==null&&o!==void 0)` +
    '__vitant_data(R,__vitant_plain(o)?R.O(R.B(o)):o,k)}return o[k]}',
  // For a property written with a dot the read itself stays where it was
  // written: one shared `o[k]` for every property of every object of a file
  // is the slowest read there is, and it is made on each evaluation,
  // mutant or not.
  `function __vitant_at(o,k){var R=${RUNTIME_GLOBAL};if(R.a<0&&o!==null&&o!==void 0)` +
    '__vitant_data(R,__vitant_plain(o)?R.O(R.B(o)):o,k);return o}',
  // The same check for a name that may be a property of the global object.
  `function __vitant_name(k,v){var R=${RUNTIME_GLOBAL};if(R.a<0)__vitant_data(R,R.g,k);return v}`,
  'function __vitant_data(R,p,k){for(;p!==null;p=R.O(p)){if(R.P(p)){R.v++;break}var d=R.G(p,k);if(d){if(d.get)R.v++;break}}}',
].join('\n')

function replacesSite(site: Site, mutation: NodeMutation): boolean {
  return mutation.start === site.start && mutation.end === site.end
}

/**
 * Decides, children first, which mutants the unmutated run can clear. A
 * mutant's changed value is followed through enclosing arithmetic,
 * comparisons and `Math` calls for as long as nothing else could have
 * observed it; it counts only if it still differs where the chain ends.
 */
function planProbes(site: Site, tracked: Set<number>): void {
  for (const child of site.children) planProbes(child, tracked)
  if (site.kind !== 'expr') return
  const own: number[] = []
  site.mutations.forEach((mutation, index) => {
    const kind = mutation.probe?.kind
    if (!replacesSite(site, mutation)) return
    if (kind === 'constant' || (kind === 'operator' && site.operands)) own.push(index)
  })
  const inputs = inputsOf(site)
  const feeds = inputs.map((range): Feed => {
    const child = inputSite(site, range)
    if (!child) return { shadows: false, literals: [] }
    const literals = child.mutations.flatMap((mutation, index) =>
      mutation.probe?.kind === 'literal' && replacesSite(child, mutation)
        ? [{ id: child.firstMutant + index, text: mutation.replacement }]
        : [],
    )
    return { shadows: child.plan?.feeds !== undefined, literals }
  })
  const fed = feeds.some((feed) => feed.shadows || feed.literals.length > 0)
  if (own.length === 0 && !fed && !site.guard) return
  site.plan = { own, feeds: site.operands || fed || (site.call && site.guard) ? feeds : undefined }
  for (const index of own) tracked.add(site.firstMutant + index)
  if (!site.plan.feeds) return
  feeds.forEach((feed, index) => {
    for (const literal of feed.literals) tracked.add(literal.id)
    if (feed.shadows) inputSite(site, inputs[index])!.deferred = true
  })
}

const expressionTypes = new Set([
  'ArrayExpression',
  'ArrowFunctionExpression',
  'AssignmentExpression',
  'AwaitExpression',
  'BinaryExpression',
  'CallExpression',
  'ChainExpression',
  'ClassExpression',
  'ConditionalExpression',
  'FunctionExpression',
  'Identifier',
  'ImportExpression',
  'JSXElement',
  'JSXFragment',
  'Literal',
  'LogicalExpression',
  'MemberExpression',
  'MetaProperty',
  'NewExpression',
  'ObjectExpression',
  'SequenceExpression',
  'TaggedTemplateExpression',
  'TemplateLiteral',
  'ThisExpression',
  'TSAsExpression',
  'TSNonNullExpression',
  'TSSatisfiesExpression',
  'TSTypeAssertion',
  'UnaryExpression',
  'UpdateExpression',
  'YieldExpression',
])

/** The name the language gives an anonymous function that is the `key` child of `parent`. */
function givenName(parent: Node, key: string): string | undefined {
  const nameOf = (node: Node): string | undefined =>
    node.type === 'Identifier'
      ? node.name
      : node.type === 'PrivateIdentifier'
        ? `#${node.name}`
        : node.type === 'Literal' && node.regex === undefined && node.bigint === undefined
          ? String(node.value)
          : undefined
  switch (parent.type) {
    case 'VariableDeclarator':
      return key === 'init' && parent.id.type === 'Identifier' ? parent.id.name : undefined
    case 'AssignmentExpression':
      return key === 'right' && parent.left.type === 'Identifier' && ['=', '||=', '&&=', '??='].includes(parent.operator)
        ? parent.left.name
        : undefined
    case 'AssignmentPattern':
      return key === 'right' && parent.left.type === 'Identifier' ? parent.left.name : undefined
    case 'Property':
    case 'PropertyDefinition': {
      if (key !== 'value' || parent.computed) return undefined
      const name = nameOf(parent.key)
      // `__proto__: value` sets the prototype and names nothing.
      return parent.type === 'Property' && name === '__proto__' ? undefined : name
    }
    case 'ExportDefaultDeclaration':
      return 'default'
    default:
      return undefined
  }
}

function isChainLink(node: Node): boolean {
  return (
    node.type === 'MemberExpression' ||
    node.type === 'CallExpression' ||
    node.type === 'TSNonNullExpression'
  )
}

/**
 * Whether `node` can be wrapped in a parenthesized conditional without
 * changing what the surrounding code means.
 */
function canPlaceExpression(node: Node, parent: Node, key: string, grandparent?: Node): boolean {
  switch (parent.type) {
    case 'MemberExpression':
      if (key === 'object') return !isChainLink(node)
      return parent.computed
    case 'CallExpression':
      // `(a?.b)()` still calls with `a` as `this`; a conditional in its place would not.
      return !(key === 'callee' && (isChainLink(node) || node.type === 'ChainExpression'))
    case 'TSNonNullExpression':
      return !isChainLink(node)
    case 'ChainExpression':
    case 'TaggedTemplateExpression':
    case 'UpdateExpression':
    case 'ArrayPattern':
    case 'ObjectPattern':
    case 'RestElement':
    case 'JSXElement':
    case 'JSXFragment':
    case 'JSXAttribute':
    case 'Decorator':
      return false
    case 'UnaryExpression':
      return parent.operator !== 'delete'
    case 'AssignmentExpression':
    case 'AssignmentPattern':
    case 'ForInStatement':
    case 'ForOfStatement':
      return key !== 'left'
    case 'VariableDeclarator':
      return key !== 'id'
    case 'Property':
      if (key === 'key') return false
      return grandparent?.type !== 'ObjectPattern'
    case 'PropertyDefinition':
    case 'MethodDefinition':
    case 'AccessorProperty':
      return key !== 'key'
    default:
      return true
  }
}

function hasLexicalDeclaration(statements: Node[]): boolean {
  return statements.some(
    (statement) =>
      statement.type === 'ClassDeclaration' ||
      statement.type === 'FunctionDeclaration' ||
      (statement.type === 'VariableDeclaration' && statement.kind !== 'var'),
  )
}

function lineStartsOf(source: string): number[] {
  const starts = [0]
  for (let i = 0; i < source.length; i++) {
    if (source.charCodeAt(i) === 10) starts.push(i + 1)
  }
  return starts
}

function positionAt(lineStarts: number[], offset: number): Position {
  let low = 0
  let high = lineStarts.length - 1
  while (low < high) {
    const mid = (low + high + 1) >> 1
    if (lineStarts[mid] <= offset) low = mid
    else high = mid - 1
  }
  return { line: low + 1, column: offset - lineStarts[low] }
}

/** The first error that keeps `source` from parsing, with its 1-based line and column, if there is one. */
export function parseError(source: string, filename: string): string | undefined {
  const error = parseSync(filename, source, { preserveParens: false }).errors.find((error) => error.severity === 'Error')
  if (!error) return undefined
  const at = error.labels[0]?.start
  if (at === undefined) return error.message
  const { line, column } = positionAt(lineStartsOf(source), at)
  return `${error.message} at ${line}:${column + 1}`
}

export function instrument(
  source: string,
  filename: string,
  options: InstrumentOptions,
): InstrumentResult | undefined {
  const parsed = parseSync(filename, source, { preserveParens: false })
  if (parsed.errors.some((error) => error.severity === 'Error')) return undefined

  const comments = parsed.comments
  const findOperator = (from: number, to: number, operator: string): number => {
    let commentIndex = 0
    for (let i = from; i <= to - operator.length; i++) {
      while (commentIndex < comments.length && comments[commentIndex].end <= i) commentIndex++
      const comment = comments[commentIndex]
      if (comment && comment.start <= i) {
        i = comment.end - 1
        continue
      }
      if (source.startsWith(operator, i)) return i
    }
    return -1
  }

  const lineStarts = lineStartsOf(source)
  const inScope = (start: number, end: number): boolean => {
    if (!options.lines) return true
    const first = positionAt(lineStarts, start).line
    const last = positionAt(lineStarts, end).line
    for (let line = first; line <= last; line++) {
      if (!options.lines.has(line)) return false
    }
    return true
  }

  const sites = new Map<string, Site>()
  const path: { node: Node; key: string | undefined }[] = []
  /** The functions in no other function, in the order they begin. */
  const outermost: [number, number][] = []
  let functionDepth = 0
  let unplaced = 0
  // Probes call built-ins as properties of these globals; a file that uses
  // one of the names in any other way might have its own.
  const notGlobal = new Set<string>()
  interface Condition {
    node: Node
    mutations: NodeMutation[]
    /** Something in it can run code where no count of it can be placed. */
    broken: boolean
    /** How many sealed nodes enclosed it. */
    sealedAt: number
  }
  const conditions: Condition[] = []
  /** Where expression statements in a list of statements begin. */
  const statementStarts = new Set<number>()
  /**
   * The test and update of each `for` whose init declares with `await using`.
   * A function made in either, even one never called, makes the V8 of Node 24
   * emit bytecode it then aborts on, so the switches put none there.
   */
  const awaitUsingHeads: [number, number][] = []
  /** Enclosing conditions that a tracked constant replaces. */
  const guarded: Condition[] = []
  /** Enclosing nodes below which nothing is checked: they count as a whole, or run nothing. */
  const sealed: Node[] = []

  const siteFor = (
    kind: SiteKind,
    node: Node,
    bodyStart: number,
    name?: string,
    test = false,
  ): Site => {
    const id = `${kind}:${node.start}:${node.end}`
    let site = sites.get(id)
    if (!site) {
      site = {
        kind,
        start: node.start,
        end: node.end,
        bodyStart,
        name,
        test,
        mutations: [],
        children: [],
        id: -1,
        firstMutant: -1,
        deferred: false,
      }
      sites.set(id, site)
    }
    return site
  }

  const place = (node: Node): Site | undefined => {
    if (node.type === 'BlockStatement') {
      const parent = path.at(-2)?.node
      const isFunctionBody = parent && 'params' in parent
      const directives = isFunctionBody
        ? node.body.filter(
            (statement: Node) =>
              statement.type === 'ExpressionStatement' && statement.directive != null,
          )
        : []
      const site = siteFor('block', node, directives.at(-1)?.end ?? node.start + 1)
      site.functionBody = Boolean(isFunctionBody)
      return site
    }
    if (node.type === 'SwitchCase') {
      if (hasLexicalDeclaration(node.consequent)) return undefined
      return siteFor('case', node, node.consequent[0].start)
    }
    for (let i = path.length - 1; i > 0; i--) {
      const candidate = path[i].node
      if (!expressionTypes.has(candidate.type)) return undefined
      const parent = path[i - 1].node
      if (canPlaceExpression(candidate, parent, path[i].key!, path[i - 2]?.node)) {
        return siteFor(
          'expr',
          candidate,
          candidate.start,
          candidate.type === 'ArrowFunctionExpression' ? givenName(parent, path[i].key!) : undefined,
          testParents.has(parent.type) && path[i].key === 'test',
        )
      }
    }
    return undefined
  }

  walk(
    parsed.program,
    ({ node, parent, key, ancestors }) => {
      path.push({ node, key })
      if (functionTypes.has(node.type) && functionDepth++ === 0) outermost.push([node.start, node.end])
      if (!parent) return
      if (
        node.type === 'ForStatement' ||
        node.type === 'WhileStatement' ||
        node.type === 'DoWhileStatement'
      ) {
        siteFor('loop', node.body, node.body.start)
      }
      if (node.type === 'ExpressionStatement' && statementLists.has(parent.type)) statementStarts.add(node.start)
      if (node.type === 'ForStatement' && node.init?.type === 'VariableDeclaration' && node.init.kind === 'await using') {
        for (const part of [node.test, node.update]) if (part) awaitUsingHeads.push([part.start, part.end])
      }
      if (node.type === 'Identifier' && namespaces.has(node.name)) {
        if (parent.type !== 'MemberExpression' || key !== 'object') notGlobal.add(node.name)
      }
      const operandsOf = (binary: Node): Site['operands'] => ({
        left: [binary.left.start, binary.left.end],
        right: [binary.right.start, binary.right.end],
        operator: binary.operator,
      })
      const mutations = mutationsOf(node, { source, parent, key, ancestors, findOperator })
      if (mutations.length > 0 && inScope(node.start, node.end)) {
        const site = place(node)
        if (site) {
          site.mutations.push(...mutations)
          if (site.kind === 'expr' && node.type === 'BinaryExpression' && site.start === node.start && site.end === node.end) {
            site.operands = operandsOf(node)
          }
          if (mutations.some((mutation) => mutation.probe?.kind === 'constant')) {
            const condition = { node, mutations, broken: false, sealedAt: sealed.length }
            guarded.push(condition)
            conditions.push(condition)
          }
        } else {
          unplaced += mutations.length
        }
      }
      const callee = node.type === 'CallExpression' ? node.callee : undefined
      const receiver: string | undefined =
        callee?.type === 'MemberExpression' && !callee.optional && callee.object.type === 'Identifier'
          ? callee.object.name
          : undefined
      const callable =
        callee !== undefined &&
        !node.optional &&
        node.arguments.every((argument: Node) => argument.type !== 'SpreadElement') &&
        canPlaceExpression(node, parent, key!, ancestors.at(-2))
      const asCall = (): Site => {
        const site = siteFor('expr', node, node.start, undefined, testParents.has(parent.type) && key === 'test')
        site.call = {
          callee: [callee.start, callee.end],
          args: node.arguments.map((argument: Node) => [argument.start, argument.end]),
          receiver,
        }
        return site
      }
      // A condition inside a sealed part of another is checked for its own
      // sake; the outer one already counts that part as a whole.
      const open = guarded.filter((condition) => condition.sealedAt === sealed.length)
      if (open.length === 0) {
        // Outside a replaced condition only `Math` calls matter, for carrying
        // a changed argument through them.
        if (callable && receiver === 'Math' && node.arguments.length > 0) asCall()
        return
      }
      // A constant in place of a condition drops the evaluation of everything
      // in it, so what could run code there is checked, or counted, as it is
      // evaluated.
      if (!expressionTypes.has(node.type)) return
      if (node.type === 'Identifier') {
        const named =
          (parent.type === 'MemberExpression' && key === 'property' && !parent.computed) ||
          (parent.type === 'Property' && key === 'key' && !parent.computed && !parent.shorthand)
        if (named || isPlainName(node.name, ancestors)) return
        // `{ name }` reads the name, and has no place to put the check.
        if (parent.type === 'Property' && parent.shorthand) for (const condition of open) condition.broken = true
        else siteFor('expr', node, node.start).global = node.name
      } else if (isPlainRead(node) && !isOnImportMeta(node)) {
        siteFor('expr', node, node.start).read = {
          object: [node.object.start, node.object.end],
          key: node.computed ? [node.property.start, node.property.end] : node.property.name,
        }
      } else if (convertsOperands(node)) {
        const site = siteFor('expr', node, node.start)
        site.operands ??= operandsOf(node)
        site.guard = true
      } else if (callable && (callee.type === 'Identifier' || (receiver !== undefined && namespaces.has(receiver)))) {
        asCall().guard = true
      } else if (node.type === 'ArrowFunctionExpression' || node.type === 'FunctionExpression') {
        // Creating a function runs nothing, and its body is not part of the condition.
        sealed.push(node)
      } else if (!isTransparent(node, ancestors)) {
        if (canPlaceExpression(node, parent, key!, ancestors.at(-2))) siteFor('expr', node, node.start).mark = true
        else for (const condition of open) condition.broken = true
        sealed.push(node)
      }
    },
    ({ node }) => {
      path.pop()
      if (functionTypes.has(node.type)) functionDepth--
      if (guarded.at(-1)?.node === node) guarded.pop()
      if (sealed.at(-1) === node) sealed.pop()
    },
  )

  for (const condition of conditions) {
    if (!condition.broken) continue
    for (const mutation of condition.mutations) if (mutation.probe?.kind === 'constant') mutation.probe = undefined
  }
  for (const site of sites.values()) {
    if (!site.call?.receiver || !notGlobal.has(site.call.receiver)) continue
    // The call is made in place again, so its callee has to stay the member
    // expression it was: read through a check, the method would lose its `this`.
    const [calleeStart, calleeEnd] = site.call.callee
    for (const inner of sites.values()) {
      if (inner.start === calleeStart && inner.end === calleeEnd) inner.read = undefined
    }
    site.call = undefined
    if (site.guard) {
      site.guard = false
      site.mark = true
    }
  }
  const ordered = [...sites.values()]
    .filter((site) => site.kind === 'loop' || site.mutations.length > 0 || site.call || site.read || site.guard || site.global || site.mark)
    // A loop guard has to wrap a block site that covers the same range.
    .sort((a, b) => a.start - b.start || b.end - a.end || Number(b.kind === 'loop') - 1)
  if (ordered.every((site) => site.mutations.length === 0)) {
    return { code: source, mutants: [], siteCount: 0, readSites: 0, bindings: new Map(), exports: new Map(), checked: new Set(), unplaced, tree: { outer: [], parent: [] } }
  }

  const roots: Site[] = []
  const stack: Site[] = []
  const mutants: Mutant[] = []
  const tree: InstrumentResult['tree'] = { outer: [], parent: [] }
  const outerOf = (site: Site): number => {
    let low = 0
    let high = outermost.length - 1
    while (low <= high) {
      const mid = (low + high) >> 1
      if (outermost[mid][0] <= site.start) low = mid + 1
      else high = mid - 1
    }
    return high >= 0 && site.end <= outermost[high][1] ? high + 1 : 0
  }
  let nextMutant = options.mutantBase
  let siteCount = 0
  for (const site of ordered) {
    if (site.mutations.length > 0) site.id = options.siteBase + siteCount++
    site.firstMutant = nextMutant
    for (const mutation of site.mutations) {
      mutants.push({
        id: nextMutant++,
        site: site.id,
        mutator: mutation.mutator,
        replacement: mutation.replacement,
        start: mutation.start,
        end: mutation.end,
        loc: {
          start: positionAt(lineStarts, mutation.start),
          end: positionAt(lineStarts, mutation.end),
        },
        tracked: false,
      })
    }
    while (stack.length > 0 && stack.at(-1)!.end <= site.start) stack.pop()
    const parent = stack.at(-1)
    if (parent) parent.children.push(site)
    else roots.push(site)
    if (site.mutations.length > 0) {
      tree.outer.push(outerOf(site))
      tree.parent.push(stack.findLast((around) => around.mutations.length > 0)?.id ?? -1)
    }
    stack.push(site)
  }

  const tracked = new Set<number>()
  for (const root of roots) planProbes(root, tracked)
  for (const mutant of mutants) mutant.tracked = tracked.has(mutant.id)

  const watched = watchedBindings(parsed.program)
  const sliceOf = slices(watched)
  const bindings = new Map<string, number>()
  const exports = new Map<string, number>()
  const readSite = (name: string): number => {
    let site = bindings.get(name)
    if (site === undefined) {
      site = options.siteBase + siteCount + bindings.size
      bindings.set(name, site)
      for (const as of watched.get(name)!.exportedAs) exports.set(as, site)
    }
    return site
  }
  for (const mutant of mutants) {
    const binding = bindingAt(watched, mutant.start, mutant.end)
    if (!binding) continue
    const slice = [...sliceOf.get(binding.name)!].sort((a, b) => watched.get(a)!.init[0] - watched.get(b)!.init[0])
    mutant.reads = slice.map(readSite)
    // Made again from the bindings it reads as they are then: those of the
    // slice are made again first, and any other has to be one nothing can
    // have changed since the module loaded, a primitive. An object a test
    // or the module itself had changed would give another value.
    const unchanged = (name: string) => slice.includes(name) || watched.get(name)?.primitive === true
    if (slice.every((name) => watched.get(name)!.again !== undefined && watched.get(name)!.reads.every(unchanged))) mutant.again = slice.map(readSite)
  }
  /** Bindings that are to be made again, by name; their `const` becomes a `let` of the same length. */
  const remade = new Set(mutants.flatMap((mutant) => (mutant.again ? [...sliceOf.get(bindingAt(watched, mutant.start, mutant.end)!.name)!] : [])))
  for (const name of remade) {
    const at = watched.get(name)!.again!
    source = `${source.slice(0, at)}let  ${source.slice(at + 5)}`
  }

  // Probes are function declarations so they exist before any module code
  // runs, including code reached through an import cycle.
  const probes: string[] = []
  let probeCount = 0
  const G = RUNTIME_GLOBAL
  const inside = (site: Site, range: [number, number]) =>
    renderRange(
      range[0],
      range[1],
      site.children.filter((child) => child.start >= range[0] && child.end <= range[1]),
    )
  const probe = (site: Site): string => {
    // Rendered at most once: rendering a child registers its probe.
    const whole = () => {
      if (site.mark) return `(${G}.v++,(${renderRange(site.start, site.end, site.children)}))`
      if (site.global) return `__vitant_name(${JSON.stringify(site.global)},${site.global})`
      if (!site.read) return renderRange(site.start, site.end, site.children)
      const { object, key } = site.read
      const dotted = typeof key === 'string' && /^[\p{ID_Start}$_][\p{ID_Continue}$]*$/u.test(key) && source.slice(site.end - key.length - 1, site.end) === `.${key}`
      if (dotted) return `__vitant_at((${inside(site, object)}),${JSON.stringify(key)}).${key}`
      const name = typeof key === 'string' ? JSON.stringify(key) : `(${inside(site, key)})`
      return `__vitant_get((${inside(site, object)}),${name})`
    }
    const { plan } = site
    if (!plan) return whole()
    const name = `__vitant_p${probeCount++}`
    if (!plan.feeds) {
      const marks = plan.own.map((index) => {
        const constant = site.mutations[index].probe as { value: boolean; truthiness: boolean }
        const differs =
          constant.truthiness || site.test
            ? constant.value ? '!o' : 'o'
            : `o!==${constant.value}`
        return `if(${differs})I[${site.firstMutant + index}]=1;`
      })
      const all = plan.own.map((index) => `I[${site.firstMutant + index}]=`).join('')
      // `c` is the count of checked reads and conversions that may have run
      // code, taken before the condition was evaluated.
      probes.push(
        `function ${name}(c,o){${G}.b[${site.id}]--;if(${G}.a<0){var I=${G}.i;` +
          `if(${G}.v!==c){${all}1}else{${marks.join('')}}}return o}`,
      )
      return `(${G}.b[${site.id}]++,${name}(${G}.v,${whole()}))`
    }

    const inputs = inputsOf(site)
    const values = inputs.map((_, index) => `x${index}`)
    const apply = (args: string[]) =>
      site.operands
        ? `${args[0]} ${site.operands.operator} ${args[1]}`
        : `${G}.y(f,${site.call!.receiver ?? 'void 0'},[${args.join(',')}])`
    const replacing = (index: number, value: string) =>
      apply(values.map((name, at) => (at === index ? value : name)))
    const keep = (id: string) => `if(!__vitant_is(m,o))s={k:${id},v:m,n:s}`
    // An alternative can throw where the original did not, e.g. BigInt division by zero.
    const attempt = (id: string, alternative: string) =>
      `try{m=${alternative};${keep(id)}}catch{I[${id}]=1}`
    const computed: string[] = []
    const constants: string[] = []
    const constantIds: number[] = []
    const ids: (number | string)[] = []
    const inherited: string[] = []
    for (const index of plan.own) {
      const id = site.firstMutant + index
      const own = site.mutations[index].probe!
      if (own.kind === 'operator') {
        computed.push(attempt(String(id), `x0${own.operator}x1`))
        ids.push(id)
      } else if (own.kind === 'constant') {
        constants.push(`if(o!==${own.value})s={k:${id},v:${own.value},n:s};`)
        constantIds.push(id)
        ids.push(id)
      }
    }
    plan.feeds.forEach((feed, index) => {
      for (const literal of feed.literals) {
        computed.push(attempt(String(literal.id), replacing(index, `(${literal.text})`)))
        ids.push(literal.id)
      }
      if (!feed.shadows) return
      const list = `a${index}`
      computed.push(
        `for(k=${list};k;k=k.n){${attempt('k.k', replacing(index, 'k.v'))}}`,
      )
      inherited.push(`__vitant_mark(${list});`)
    })
    // Alternatives are computed only where that runs no code of the program:
    // on primitives, since an object would have its `valueOf` or `toString`
    // called once more than in the original, and through `Math` functions that
    // are still the built-in ones.
    const converts = site.operands && !['===', '!=='].includes(site.operands.operator)
    const plain = values.map((value) => `__vitant_plain(${value})`)
    const pure = site.call
      ? `(${G}.A(f)||${[`${G}.N(f)`, ...plain].join('&&')})`
      : converts
        ? plain.join('&&')
        : 'true'
    const dropsEvaluation = constantIds.length > 0
    if (dropsEvaluation) {
      computed.push(
        `if(${G}.v!==c){${constantIds.map((id) => `I[${id}]=`).join('')}1}else{${constants.join('')}}`,
      )
    }
    const impure =
      `${ids.map((id) => `I[${id}]=`).join('')}${ids.length ? '1;' : ''}${inherited.join('')}` +
      (site.guard ? `${G}.v++;` : '')
    const all = [
      ...plan.own.map((index) => site.firstMutant + index),
      ...plan.feeds.flatMap((feed) => feed.literals.map((literal) => literal.id)),
    ]
    // Where the original throws, a mutant might not, and code that catches
    // the error would then take another path.
    const thrown = `if(${G}.a<0){var I=${G}.i;${all.map((id) => `I[${id}]=`).join('')}${all.length ? '1;' : ''}${inherited.join('')}}throw e`
    const end = site.deferred ? `${G}.s=s` : site.test ? '__vitant_markTruthy(s,o)' : '__vitant_mark(s)'
    const body =
      `${dropsEvaluation ? `${G}.b[${site.id}]--;` : ''}${site.mark ? `${G}.v++;` : ''}` +
      `try{var o=${apply(values)}}catch(e){${thrown}}if(${G}.a<0){var I=${G}.i,s=null,m,k;` +
      `if(${pure}){${computed.join('')}}else{${impure}}${end}}return o`
    // A shadow argument is read right after its input is evaluated, before a
    // later input can run the same code again and overwrite it.
    const params = dropsEvaluation ? ['c'] : []
    const args = dropsEvaluation ? [`${G}.v`] : []
    if (site.call) {
      params.push('f')
      args.push(`(${inside(site, site.call.callee)})`)
    }
    inputs.forEach((range, index) => {
      params.push(values[index])
      args.push(`(${inside(site, range)})`)
      if (!plan.feeds![index].shadows) return
      params.push(`a${index}`)
      args.push(`${G}.s`)
    })
    probes.push(`function ${name}(${params.join(',')}){${body}}`)
    // A constant in place of the site also drops the evaluation of its
    // operands. The count stays up if one of them throws, which the constant
    // would not.
    const call = `${name}(${args.join(',')})`
    return dropsEvaluation ? `(${G}.b[${site.id}]++,${call})` : call
  }

  // One switch per site rather than one number naming the mutant on for the
  // whole program: a try may turn on several, and each says in its own
  // switch whether it ran.
  const on = (site: Site) => `${RUNTIME_GLOBAL}.q[${site.id}]`
  const hit = (site: Site) => `${RUNTIME_GLOBAL}.h[${site.id}]=1`
  const reached = (site: Site) => `${on(site)}|=${REACHED}`
  const differed = `${RUNTIME_GLOBAL}.d=1`
  let differs = false

  const renderRange = (from: number, to: number, children: Site[]): string => {
    let out = ''
    let cursor = from
    for (const child of children) {
      const rendered = renderSite(child)
      // Code written without semicolons relies on a statement not starting
      // with a parenthesis: wrapped in one, it would be read as a call of the
      // line before.
      const guard = rendered.startsWith('(') && child.start !== from && statementStarts.has(child.start) ? ';' : ''
      out += source.slice(cursor, child.start) + guard + rendered
      cursor = child.end
    }
    return out + source.slice(cursor, to)
  }

  const chain = (site: Site, original: string): string => {
    // A function without a name of its own is named after the variable,
    // property or field it is the value of, but only when it stands there
    // directly. A computed property of the same name gives it back.
    const key = JSON.stringify(site.name)
    const named = (text: string) => (site.name === undefined ? `(${text})` : `({[${key}]:${text}})[${key}]`)
    const mutatedText = (i: number) => {
      const mutation = site.mutations[i]
      return source.slice(site.start, mutation.start) + mutation.replacement + source.slice(mutation.end, site.end)
    }
    // The operator form passes the two operators as arrow functions; in the
    // head of a `for` that declares with `await using` the mutant is taken
    // to differ instead, which only leaves the speed-up out.
    const closureless = awaitUsingHeads.some(([from, to]) => site.start >= from && site.end <= to)
    // The mutation made something the original would not have, or may have.
    const differingText = (i: number) => {
      const mutation = site.mutations[i]
      const { differ } = mutation
      if (!differ || (differ.kind === 'operator' && closureless)) return `(${differed},${named(mutatedText(i))})`
      differs = true
      const replacement =
        differ.kind === 'nullish'
          ? `__vitant_nn(${differ.object})${differ.rest}`
          : `__vitant_op((${differ.left}),(${differ.right}),(l,r)=>l ${differ.replacement} r,(l,r)=>l ${differ.operator} r)`
      return named(source.slice(site.start, mutation.start) + replacement + source.slice(mutation.end, site.end))
    }
    const plain = `(${hit(site)},${site.name === undefined ? original : named(original)})`
    // One read says whether any of the site's mutants is on, which for
    // all but a few sites of the program none is.
    const n = site.mutations.length
    if (n >= REACHED) throw new Error(`${n} mutants at one site of ${filename}`)
    let inner = differingText(n - 1)
    for (let i = n - 2; i >= 0; i--) inner = `__vitant_t===${i + 1}?${differingText(i)}:${inner}`
    const which = n > 1 ? `__vitant_t&=${REACHED - 1},` : ''
    return `((__vitant_t=${on(site)})?(${on(site)}=__vitant_t|${REACHED},${which}${inner}):${plain})`
  }

  const render = (site: Site, range: (from: number, to: number, children: Site[]) => string, original: (site: Site) => string): string => {
    if (site.kind === 'loop') {
      return `{if(++${RUNTIME_GLOBAL}.n>${RUNTIME_GLOBAL}.l)${RUNTIME_GLOBAL}.x();${range(site.start, site.end, site.children)}}`
    }
    if (site.kind === 'block') {
      // A function's body stays its body: inside a block of its own,
      // `var x` next to `function x() {}` would no longer be allowed.
      if (site.functionBody) {
        return (
          `${source.slice(site.start, site.bodyStart)}if(${on(site)}){${reached(site)};${differed};return}${hit(site)};` +
          `${range(site.bodyStart, site.end - 1, site.children)}}`
        )
      }
      return (
        `${source.slice(site.start, site.bodyStart)}if(${on(site)}){${reached(site)};${differed}}else{${hit(site)};` +
        `${range(site.bodyStart, site.end - 1, site.children)}}}`
      )
    }
    if (site.kind === 'case') {
      const head = site.children.filter((child) => child.end <= site.bodyStart)
      const body = site.children.filter((child) => child.start >= site.bodyStart)
      return (
        `${range(site.start, site.bodyStart, head)}if(${on(site)}){${reached(site)};${differed}}else{${hit(site)};` +
        `${range(site.bodyStart, site.end, body)}}`
      )
    }
    if (site.mutations.length === 0) return original(site)
    return chain(site, original(site))
  }

  // A probe is paid for on every evaluation, a call with a `try` around
  // the original and a checked read for every property in it, and with a
  // mutant on it has nothing to find out: that made code with a mutant on
  // as slow as code being probed, some twenty times the plain code in a
  // tight loop. So each outermost probed expression is there twice, with
  // its probes for the run without a mutant and without them for every
  // other. The second keeps every switch and loop guard.
  const plainCache = new Map<Site, string>()
  const renderPlainRange = (from: number, to: number, children: Site[]): string => {
    let out = ''
    let cursor = from
    for (const child of children) {
      const rendered = renderPlain(child)
      const guard = rendered.startsWith('(') && child.start !== from && statementStarts.has(child.start) ? ';' : ''
      out += source.slice(cursor, child.start) + guard + rendered
      cursor = child.end
    }
    return out + source.slice(cursor, to)
  }
  const renderPlain = (site: Site): string => {
    const cached = plainCache.get(site)
    if (cached !== undefined) return cached
    const text = render(site, renderPlainRange, (s) => renderPlainRange(s.start, s.end, s.children))
    plainCache.set(site, text)
    return text
  }

  let bypassDepth = 0
  const renderSite = (site: Site): string => {
    const probed = site.kind === 'expr' && Boolean(site.plan || site.read || site.mark || site.global)
    const bypass = probed && bypassDepth === 0
    if (bypass) bypassDepth++
    const text = render(site, renderRange, probe)
    if (!bypass) return text
    bypassDepth--
    return `(${RUNTIME_GLOBAL}.a<0?${text}:${renderPlain(site)})`
  }

  // Before the module's own code and after its directives, which stop being
  // directives behind a statement. A site that ran before this, a hoisted
  // function called through an import cycle, says the module began earlier.
  const program = parsed.program as Node
  let start = (program.hashbang as Node | null)?.end ?? 0
  for (const statement of program.body as Node[]) {
    if (statement.type !== 'ExpressionStatement' || statement.directive == null) break
    start = statement.end
  }
  const begins = `;${G}.m&&${G}.m(${options.siteBase},${options.siteBase + siteCount});`
  const body =
    siteCount === 0
      ? renderRange(0, source.length, roots)
      : renderRange(0, start, roots.filter((site) => site.end <= start)) + begins + renderRange(start, source.length, roots.filter((site) => site.start >= start))
  // Called in a copy made after the module loaded, with the mutant on: the
  // value is then what the module would have made with it on from the start.
  // Built-ins replaced since the module loaded would make another one.
  const within = (list: Site[], from: number, to: number): Site[] =>
    list.flatMap((site) => (site.start >= from && site.end <= to ? [site] : site.end > from && site.start < to ? within(site.children, from, to) : []))
  const again = [...remade].map((name, index) => {
    const [from, to] = watched.get(name)!.init
    // One for every time the module is loaded, as `vi.resetModules` can make it.
    return `function __vitant_r${index}(){if(!${G}.k())throw 0;${name}=(${renderRange(from, to, within(roots, from, to))})}(${G}.e[${bindings.get(name)}]??=[]).push(__vitant_r${index});`
  })
  // A primitive's operators run no code of the project; anything else the original's might.
  const differHelpers = differs
    ? `function __vitant_nn(o){if(o==null)${differed};return o}\n` +
      `function __vitant_pv(v){return v===null||(typeof v!=='object'&&typeof v!=='function')}\n` +
      `function __vitant_op(l,r,m,o){var v=m(l,r);if(__vitant_pv(l)&&__vitant_pv(r)){try{if(!Object.is(o(l,r),v))${differed}}catch(e){${differed}}}else ${differed};return v}\n`
    : ''
  const code = `${body}\nvar __vitant_t;\n${differHelpers}${again.length ? `${again.join('')}\n` : ''}${probes.length ? `${probes.join('\n')}\n${probeHelpers}\n` : ''}`
  // A construct the placement gets wrong must not take the run down with
  // it, or pass for code no test reaches: the file is left out and named.
  // The check includes what a parser alone lets through, a name declared
  // twice for one, and counts against the source, which may hold some itself.
  const errorsIn = (text: string) => parseSync(filename, text, { showSemanticErrors: true }).errors.length
  if (errorsIn(code) > errorsIn(source)) return undefined
  return {
    code,
    mutants,
    siteCount,
    readSites: bindings.size,
    bindings,
    exports,
    checked: new Set([...bindings.keys()].filter((name) => watched.get(name)!.builtins)),
    unplaced,
    tree,
  }
}
