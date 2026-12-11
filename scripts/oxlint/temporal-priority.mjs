// Lint rules that keep every Temporal workflow start on an explicit, named
// priority. Temporal dispatches a task queue's backlog in priority order and a
// start without one runs at the default (3), behind every retry (2): a
// user-initiated delete once waited an hour behind 3,000 retried uploads.
// The priorities are the PRIORITY_* constants in
// packages/temporal/src/queues.ts.

const QUEUES_FILE = /packages\/temporal\/src\/queues\.ts$/;
const PRIORITY_CONSTANT = /^PRIORITY_[A-Z_]+$/;

// Workflow-start functions whose second argument is the start options.
const START_FUNCTIONS = new Set([
  'startBackground',
  'signalWithStartBackground',
  'startChild',
  'executeChild',
]);
// `<client>.workflow.<method>(workflow, options)`
const CLIENT_METHODS = new Set(['start', 'signalWithStart', 'execute']);
// Calls that produce a priority from the running workflow.
const PRIORITY_HELPERS = new Set(['inheritPriority']);

function propertyName(node) {
  if (node.computed) return null;
  if (node.type === 'Identifier') return node.name;
  if (node.type === 'Literal') return String(node.value);
  return null;
}

/** The options argument of a workflow start, or undefined if not one. */
function startOptions(call) {
  const { callee } = call;
  let isStart = false;
  if (callee.type === 'Identifier') {
    isStart = START_FUNCTIONS.has(callee.name);
  } else if (
    callee.type === 'MemberExpression' &&
    CLIENT_METHODS.has(propertyName(callee.property)) &&
    callee.object.type === 'MemberExpression' &&
    propertyName(callee.object.property) === 'workflow'
  ) {
    isStart = true;
  }
  if (!isStart) return undefined;
  return call.arguments[1] ?? null;
}

function priorityProperty(options) {
  return options.properties.find(
    (p) =>
      p.type === 'Property' &&
      propertyName(p.key) === 'priority' &&
      !p.computed,
  );
}

/** Whether `node` is an acceptable value for a start's `priority`. */
function isNamedPriority(node) {
  switch (node.type) {
    case 'ObjectExpression': {
      const key = node.properties.find(
        (p) => p.type === 'Property' && propertyName(p.key) === 'priorityKey',
      );
      // priorityKey's own value is checked by the priorityKey visitor.
      return Boolean(key);
    }
    case 'CallExpression':
      return (
        node.callee.type === 'Identifier' &&
        PRIORITY_HELPERS.has(node.callee.name)
      );
    case 'ConditionalExpression':
      return (
        isNamedPriority(node.consequent) && isNamedPriority(node.alternate)
      );
    case 'Identifier':
      // A `priority` parameter passed through by a helper that requires one.
      return node.name === 'priority';
    default:
      return false;
  }
}

const requirePriority = {
  meta: {
    type: 'problem',
    docs: {
      description:
        'Every Temporal workflow start names its priority (PRIORITY_* from @letschurch/temporal/queues).',
    },
  },
  create(context) {
    return {
      CallExpression(node) {
        const options = startOptions(node);
        if (options === undefined) return;
        if (options === null) {
          context.report({
            node,
            message:
              'Pass start options with a `priority` (PRIORITY_* from @letschurch/temporal/queues, or inheritPriority()).',
          });
          return;
        }
        if (options.type !== 'ObjectExpression') {
          context.report({
            node: options,
            message:
              'Write the start options inline so their `priority` is visible.',
          });
          return;
        }
        if (!priorityProperty(options)) {
          context.report({
            node: options,
            message:
              'Set `priority` explicitly (PRIORITY_* from @letschurch/temporal/queues, or inheritPriority()); the default runs behind every retry.',
          });
        }
      },
    };
  },
};

const priorityConstant = {
  meta: {
    type: 'problem',
    docs: {
      description:
        'Priorities are the PRIORITY_* constants from @letschurch/temporal/queues, never literals.',
    },
  },
  create(context) {
    const inQueuesFile = QUEUES_FILE.test(context.filename);
    return {
      Property(node) {
        if (propertyName(node.key) !== 'priorityKey' || inQueuesFile) return;
        const { value } = node;
        if (value.type === 'Identifier' && PRIORITY_CONSTANT.test(value.name)) {
          return;
        }
        context.report({
          node: value,
          message:
            '`priorityKey` must be a PRIORITY_* constant from @letschurch/temporal/queues.',
        });
      },
      CallExpression(node) {
        const options = startOptions(node);
        if (!options || options.type !== 'ObjectExpression') return;
        const priority = priorityProperty(options);
        if (priority && !isNamedPriority(priority.value)) {
          context.report({
            node: priority.value,
            message:
              '`priority` must be `{ priorityKey: PRIORITY_* }` or inheritPriority().',
          });
        }
      },
      VariableDeclarator(node) {
        // A PRIORITY_* name given a number is a priority defined outside
        // queues.ts.
        if (
          !inQueuesFile &&
          node.id.type === 'Identifier' &&
          PRIORITY_CONSTANT.test(node.id.name) &&
          node.init?.type === 'Literal' &&
          typeof node.init.value === 'number'
        ) {
          context.report({
            node: node.id,
            message:
              'Define priorities in @letschurch/temporal/queues, not here.',
          });
        }
      },
    };
  },
};

export default {
  meta: { name: 'temporal' },
  rules: {
    'require-priority': requirePriority,
    'priority-constant': priorityConstant,
  },
};
