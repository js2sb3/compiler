import {booleanLiteral, literal, variableReads} from "./ir.js";

const BOOLEAN_REPORTERS = new Set([
  "argument_reporter_boolean",
  "operator_and",
  "operator_equals",
  "operator_gt",
  "operator_lt",
  "operator_not",
  "operator_or"
]);

const NUMERIC_REPORTERS = new Set([
  "operator_add",
  "operator_divide",
  "operator_mathop",
  "operator_mod",
  "operator_multiply",
  "operator_random",
  "operator_round",
  "operator_subtract"
]);

// Inlining is limited to reporters whose value does not consume or mutate
// runtime state. This keeps custom-block argument evaluation count observable.
const STABLE_REPORTERS = new Set([
  ...BOOLEAN_REPORTERS,
  ...NUMERIC_REPORTERS,
  "argument_reporter_string_number",
  "data_itemnumoflist",
  "data_itemoflist",
  "data_lengthoflist",
  "data_listcontainsitem",
  "data_listcontents",
  "data_variable",
  "operator_contains",
  "operator_join",
  "operator_length",
  "operator_letter_of"
]);
STABLE_REPORTERS.delete("operator_random");

const isLiteral = expression => expression?.op === "literal";
const isBooleanLiteral = expression => (
  isLiteral(expression) && expression.valueType === "boolean"
);
const isNumberLiteral = expression => (
  isLiteral(expression) &&
  expression.valueType === "number" &&
  Number.isFinite(Number(expression.value))
);
const isTextLiteral = expression => (
  isLiteral(expression) && expression.valueType === "text"
);

const isBooleanExpression = expression => (
  expression?.staticType === "boolean" ||
  expression?.valueType === "boolean" ||
  BOOLEAN_REPORTERS.has(expression?.op)
);

const isNumericExpression = expression => (
  expression?.staticType === "number" ||
  expression?.valueType === "number" ||
  NUMERIC_REPORTERS.has(expression?.op)
);

const numericLiteralValue = expression => Number(expression.value);
const isNumericValue = (expression, value) => (
  isNumberLiteral(expression) &&
  Object.is(numericLiteralValue(expression), value)
);

const finiteLiteral = value => (
  Number.isFinite(value) ? literal(value, "number") : null
);

const scratchMod = (left, right) => {
  if (right === 0) return NaN;
  let result = left % right;
  if (result / right < 0) result += right;
  return result;
};

const foldNumericBinary = expression => {
  const inputNames = {
    operator_add: ["NUM1", "NUM2"],
    operator_subtract: ["NUM1", "NUM2"],
    operator_multiply: ["NUM1", "NUM2"],
    operator_divide: ["NUM1", "NUM2"],
    operator_mod: ["NUM1", "NUM2"]
  }[expression.op];
  if (!inputNames) return null;
  const left = expression.inputs?.[inputNames[0]];
  const right = expression.inputs?.[inputNames[1]];
  if (!isNumberLiteral(left) || !isNumberLiteral(right)) return null;
  const a = numericLiteralValue(left);
  const b = numericLiteralValue(right);
  const value = {
    operator_add: () => a + b,
    operator_subtract: () => a - b,
    operator_multiply: () => a * b,
    operator_divide: () => a / b,
    operator_mod: () => scratchMod(a, b)
  }[expression.op]();
  return finiteLiteral(value);
};

const simplifyExpression = expression => {
  if (!expression?.op || expression.op === "literal") return expression;

  const numericFold = foldNumericBinary(expression);
  if (numericFold) return numericFold;

  if (expression.op === "operator_not") {
    const operand = expression.inputs?.OPERAND;
    if (isBooleanLiteral(operand)) return booleanLiteral(!operand.value);
    if (
      operand?.op === "operator_not" &&
      isBooleanExpression(operand.inputs?.OPERAND)
    ) {
      return operand.inputs.OPERAND;
    }
    return expression;
  }

  if (expression.op === "operator_and" || expression.op === "operator_or") {
    const left = expression.inputs?.OPERAND1;
    const right = expression.inputs?.OPERAND2;
    if (expression.op === "operator_and") {
      if (
        (isBooleanLiteral(left) && !left.value) ||
        (isBooleanLiteral(right) && !right.value)
      ) return booleanLiteral(false);
      if (isBooleanLiteral(left) && left.value && isBooleanExpression(right)) return right;
      if (isBooleanLiteral(right) && right.value && isBooleanExpression(left)) return left;
    } else {
      if (
        (isBooleanLiteral(left) && left.value) ||
        (isBooleanLiteral(right) && right.value)
      ) return booleanLiteral(true);
      if (isBooleanLiteral(left) && !left.value && isBooleanExpression(right)) return right;
      if (isBooleanLiteral(right) && !right.value && isBooleanExpression(left)) return left;
    }
    return expression;
  }

  if (expression.op === "operator_gt" || expression.op === "operator_lt") {
    const left = expression.inputs?.OPERAND1;
    const right = expression.inputs?.OPERAND2;
    if (isNumberLiteral(left) && isNumberLiteral(right)) {
      return booleanLiteral(
        expression.op === "operator_gt"
          ? numericLiteralValue(left) > numericLiteralValue(right)
          : numericLiteralValue(left) < numericLiteralValue(right)
      );
    }
    return expression;
  }

  if (expression.op === "operator_equals") {
    const left = expression.inputs?.OPERAND1;
    const right = expression.inputs?.OPERAND2;
    if (isNumberLiteral(left) && isNumberLiteral(right)) {
      return booleanLiteral(numericLiteralValue(left) === numericLiteralValue(right));
    }
    if (isBooleanLiteral(left) && isBooleanLiteral(right)) {
      return booleanLiteral(left.value === right.value);
    }
    return expression;
  }

  if (expression.op === "operator_join") {
    const left = expression.inputs?.STRING1;
    const right = expression.inputs?.STRING2;
    if (isTextLiteral(left) && isTextLiteral(right)) {
      return literal(`${left.value}${right.value}`, "text");
    }
    return expression;
  }

  const left = expression.inputs?.NUM1;
  const right = expression.inputs?.NUM2;
  if (expression.op === "operator_add") {
    if (isNumericValue(left, 0) && isNumericExpression(right)) return right;
    if (isNumericValue(right, 0) && isNumericExpression(left)) return left;
  }
  if (
    expression.op === "operator_subtract" &&
    isNumericValue(right, 0) &&
    isNumericExpression(left)
  ) return left;
  if (expression.op === "operator_multiply") {
    if (isNumericValue(left, 1) && isNumericExpression(right)) return right;
    if (isNumericValue(right, 1) && isNumericExpression(left)) return left;
  }
  if (
    expression.op === "operator_divide" &&
    isNumericValue(right, 1) &&
    isNumericExpression(left)
  ) return left;
  return expression;
};

const optimizeExpression = expression => {
  if (!expression || typeof expression !== "object") return expression;
  if (Array.isArray(expression)) return expression.map(optimizeExpression);
  const inputs = Object.fromEntries(
    Object.entries(expression.inputs ?? {}).map(([name, input]) => [
      name,
      optimizeExpression(input)
    ])
  );
  const copy = {
    ...expression,
    inputs,
    ...(Array.isArray(expression.arguments)
      ? {arguments: expression.arguments.map(optimizeExpression)}
      : {})
  };
  return simplifyExpression(copy);
};

const readsVariable = (expression, variable) => (
  expression?.op === "data_variable" &&
  expression.variable?.id === variable?.id
);

const negatedChange = value => {
  if (isNumberLiteral(value)) return literal(-numericLiteralValue(value), "number");
  return optimizeExpression({
    op: "operator_subtract",
    inputs: {NUM1: literal(0, "number"), NUM2: value},
    fields: {}
  });
};

const setAsChange = statement => {
  if (statement.op !== "data_setvariableto" || !statement.variable) return statement;
  const value = statement.inputs?.VALUE;
  let change = null;
  if (value?.op === "operator_add") {
    if (readsVariable(value.inputs?.NUM1, statement.variable)) {
      change = value.inputs.NUM2;
    } else if (readsVariable(value.inputs?.NUM2, statement.variable)) {
      change = value.inputs.NUM1;
    }
  } else if (
    value?.op === "operator_subtract" &&
    readsVariable(value.inputs?.NUM1, statement.variable)
  ) {
    change = negatedChange(value.inputs.NUM2);
  }
  if (!change) return statement;
  return {
    ...statement,
    op: "data_changevariableby",
    inputs: {VALUE: change}
  };
};

const optimizeStatement = statement => {
  const inputs = {};
  for (const [name, input] of Object.entries(statement.inputs ?? {})) {
    inputs[name] = Array.isArray(input)
      ? optimizeBody(input)
      : optimizeExpression(input);
  }
  return setAsChange({
    ...statement,
    inputs,
    ...(Array.isArray(statement.arguments)
      ? {arguments: statement.arguments.map(optimizeExpression)}
      : {})
  });
};

const sameVariableStatement = (left, right) => (
  left?.variable?.id && left.variable.id === right?.variable?.id
);

const optimizeBody = body => {
  const result = [];
  for (const original of body ?? []) {
    const statement = optimizeStatement(original);
    if (
      statement.op === "data_changevariableby" &&
      isNumericValue(statement.inputs?.VALUE, 0)
    ) {
      continue;
    }
    if (
      statement.op === "data_setvariableto" &&
      readsVariable(statement.inputs?.VALUE, statement.variable)
    ) {
      continue;
    }
    const previous = result.at(-1);
    if (
      previous?.op === "data_setvariableto" &&
      statement.op === "data_setvariableto" &&
      sameVariableStatement(previous, statement) &&
      !variableReads(statement.inputs?.VALUE).has(statement.variable?.id)
    ) {
      result.pop();
    } else if (
      previous?.op === "data_changevariableby" &&
      statement.op === "data_changevariableby" &&
      sameVariableStatement(previous, statement) &&
      isNumberLiteral(previous.inputs?.VALUE) &&
      isNumberLiteral(statement.inputs?.VALUE)
    ) {
      const combinedValue =
        numericLiteralValue(previous.inputs.VALUE) +
        numericLiteralValue(statement.inputs.VALUE);
      if (!Number.isFinite(combinedValue)) {
        result.push(statement);
        continue;
      }
      result.pop();
      const combined = {
        ...statement,
        inputs: {
          VALUE: literal(combinedValue, "number")
        }
      };
      if (!isNumericValue(combined.inputs.VALUE, 0)) result.push(combined);
      continue;
    }
    result.push(statement);
  }
  return result;
};

const optimizeProjectBodies = project => {
  project.scripts = project.scripts.map(script => ({
    ...script,
    body: optimizeBody(script.body)
  }));
  project.procedures = project.procedures.map(procedure => ({
    ...procedure,
    body: optimizeBody(procedure.body)
  }));
};

const isStableReporter = expression => {
  if (!expression || typeof expression !== "object") return false;
  if (isLiteral(expression)) return true;
  if (!STABLE_REPORTERS.has(expression.op)) return false;
  return (
    Object.values(expression.inputs ?? {}).every(input => (
      !Array.isArray(input) && isStableReporter(input)
    )) &&
    (expression.arguments ?? []).every(isStableReporter)
  );
};

const argumentReadCounts = (expression, procedure) => {
  const counts = new Map(procedure.params.map(param => [param.id, 0]));
  let valid = true;
  const visit = value => {
    if (!value || typeof value !== "object") return;
    if (
      value.op === "argument_reporter_string_number" ||
      value.op === "argument_reporter_boolean"
    ) {
      if (!counts.has(value.argument?.id)) {
        valid = false;
      } else {
        counts.set(value.argument.id, counts.get(value.argument.id) + 1);
      }
    }
    for (const input of Object.values(value.inputs ?? {})) {
      if (!Array.isArray(input)) visit(input);
    }
    for (const argument of value.arguments ?? []) visit(argument);
  };
  visit(expression);
  return valid ? counts : null;
};

const inlineableProcedure = procedure => {
  if (
    !procedure.generated ||
    procedure.warp !== true ||
    !procedure.returnVariable?.internal ||
    procedure.params.some(param => param.type === "boolean") ||
    procedure.body.length !== 1
  ) return null;
  const statement = procedure.body[0];
  if (
    statement.op !== "data_setvariableto" ||
    statement.variable?.id !== procedure.returnVariable.id ||
    !isStableReporter(statement.inputs?.VALUE)
  ) return null;
  const reads = argumentReadCounts(statement.inputs.VALUE, procedure);
  if (!reads) return null;
  if (procedure.params.some(param => reads.get(param.id) !== 1)) return null;
  return statement;
};

const substituteArguments = (expression, argumentsById) => {
  if (!expression || typeof expression !== "object") return expression;
  if (
    (expression.op === "argument_reporter_string_number" ||
      expression.op === "argument_reporter_boolean") &&
    argumentsById.has(expression.argument?.id)
  ) {
    return optimizeExpression(argumentsById.get(expression.argument.id));
  }
  const inputs = Object.fromEntries(
    Object.entries(expression.inputs ?? {}).map(([name, input]) => [
      name,
      substituteArguments(input, argumentsById)
    ])
  );
  return {
    ...expression,
    inputs,
    ...(Array.isArray(expression.arguments)
      ? {
        arguments: expression.arguments.map(argument => (
          substituteArguments(argument, argumentsById)
        ))
      }
      : {})
  };
};

const inlineTrivialProcedures = project => {
  const candidates = new Map();
  for (const procedure of project.procedures) {
    const statement = inlineableProcedure(procedure);
    if (statement) candidates.set(procedure.id, {procedure, statement});
  }
  if (!candidates.size) return;

  const rewriteBody = body => (body ?? []).flatMap(original => {
    const inputs = Object.fromEntries(
      Object.entries(original.inputs ?? {}).map(([name, input]) => [
        name,
        Array.isArray(input) ? rewriteBody(input) : input
      ])
    );
    const statement = {...original, inputs};
    if (statement.op !== "procedures_call") return [statement];

    const candidate = candidates.get(statement.procedure?.id);
    const callArguments = statement.arguments ?? [];
    if (
      !candidate ||
      candidate.procedure.params.length !== callArguments.length ||
      !callArguments.every(isStableReporter)
    ) return [statement];

    const argumentsById = new Map(
      candidate.procedure.params.map((param, index) => [
        param.id,
        callArguments[index]
      ])
    );
    return [{
      ...candidate.statement,
      id: statement.id,
      inputs: {
        VALUE: substituteArguments(
          candidate.statement.inputs.VALUE,
          argumentsById
        )
      }
    }];
  });

  project.scripts = project.scripts.map(script => ({
    ...script,
    body: rewriteBody(script.body)
  }));
  project.procedures = project.procedures.map(procedure => ({
    ...procedure,
    body: rewriteBody(procedure.body)
  }));
};

const collectVariableUse = project => {
  const reads = new Set();
  const visitStatement = statement => {
    for (const read of variableReads({
      inputs: statement.inputs ?? {},
      arguments: statement.arguments ?? []
    })) reads.add(read);
    for (const input of Object.values(statement.inputs ?? {})) {
      if (Array.isArray(input)) input.forEach(visitStatement);
    }
  };
  project.scripts.forEach(script => script.body.forEach(visitStatement));
  project.procedures.forEach(procedure => procedure.body.forEach(visitStatement));
  return reads;
};

const removeDeadInternalWrites = (body, deadIds) => body
  .filter(statement => !(
    deadIds.has(statement.variable?.id) &&
    (statement.op === "data_setvariableto" || statement.op === "data_changevariableby")
  ))
  .map(statement => {
    const inputs = {...(statement.inputs ?? {})};
    for (const [name, input] of Object.entries(inputs)) {
      if (Array.isArray(input)) inputs[name] = removeDeadInternalWrites(input, deadIds);
    }
    return {...statement, inputs};
  });

const removeDeadTemps = project => {
  const reads = collectVariableUse(project);
  const deadIds = new Set(
    project.variables
      .filter(variable => variable.internal && !reads.has(variable.id))
      .map(variable => variable.id)
  );
  if (!deadIds.size) return;
  project.scripts = project.scripts.map(script => ({
    ...script,
    body: removeDeadInternalWrites(script.body, deadIds)
  }));
  project.procedures = project.procedures.map(procedure => ({
    ...procedure,
    body: removeDeadInternalWrites(procedure.body, deadIds)
  }));
  project.variables = project.variables.filter(variable => !deadIds.has(variable.id));
};

const variablesInStatement = statement => {
  const found = variableReads({
    inputs: Object.fromEntries(
      Object.entries(statement.inputs ?? {}).filter(([, input]) => !Array.isArray(input))
    ),
    arguments: statement.arguments ?? []
  });
  if (statement.variable) found.add(statement.variable.id);
  return found;
};

const tempIntervals = (body, eligibleIds) => {
  const intervals = new Map();
  let position = 0;
  const record = id => {
    if (!eligibleIds.has(id)) return;
    const current = intervals.get(id);
    if (current) current.end = position;
    else intervals.set(id, {id, start: position, end: position});
  };
  const visitBody = statements => {
    for (const statement of statements ?? []) {
      position += 1;
      for (const id of variablesInStatement(statement)) record(id);
      for (const input of Object.values(statement.inputs ?? {})) {
        if (Array.isArray(input)) visitBody(input);
      }
    }
  };
  visitBody(body);
  return [...intervals.values()];
};

const collectRootVariables = body => {
  const found = new Set();
  const visitBody = statements => {
    for (const statement of statements ?? []) {
      for (const id of variablesInStatement(statement)) found.add(id);
      for (const input of Object.values(statement.inputs ?? {})) {
        if (Array.isArray(input)) visitBody(input);
      }
    }
  };
  visitBody(body);
  return found;
};

const rewriteVariables = (body, aliases) => {
  const rewriteExpression = expression => {
    if (!expression || typeof expression !== "object") return expression;
    if (Array.isArray(expression)) return expression.map(rewriteExpression);
    const variable = expression.variable
      ? aliases.get(expression.variable.id) ?? expression.variable
      : null;
    const inputs = Object.fromEntries(
      Object.entries(expression.inputs ?? {}).map(([name, input]) => [
        name,
        rewriteExpression(input)
      ])
    );
    return {
      ...expression,
      inputs,
      ...(variable ? {variable} : {}),
      ...(Array.isArray(expression.arguments)
        ? {arguments: expression.arguments.map(rewriteExpression)}
        : {})
    };
  };
  return (body ?? []).map(statement => {
    const variable = statement.variable
      ? aliases.get(statement.variable.id) ?? statement.variable
      : null;
    const inputs = Object.fromEntries(
      Object.entries(statement.inputs ?? {}).map(([name, input]) => [
        name,
        Array.isArray(input)
          ? rewriteVariables(input, aliases)
          : rewriteExpression(input)
      ])
    );
    return {
      ...statement,
      inputs,
      ...(variable ? {
        variable,
        fields: {
          ...(statement.fields ?? {}),
          ...("VARIABLE" in (statement.fields ?? {})
            ? {VARIABLE: variable.name}
            : {})
        }
      } : {}),
      ...(Array.isArray(statement.arguments)
        ? {arguments: statement.arguments.map(rewriteExpression)}
        : {})
    };
  });
};

const coalesceTemps = project => {
  const roots = [
    ...project.scripts.map(script => script.body),
    ...project.procedures.map(procedure => procedure.body)
  ];
  const tempById = new Map(
    project.variables
      .filter(variable => variable.internal && variable.kind === "temp")
      .map(variable => [variable.id, variable])
  );
  if (tempById.size < 2) return;

  const owners = new Map();
  roots.forEach((body, rootIndex) => {
    for (const id of collectRootVariables(body)) {
      if (!tempById.has(id)) continue;
      const current = owners.get(id) ?? new Set();
      current.add(rootIndex);
      owners.set(id, current);
    }
  });

  const aliases = new Map();
  roots.forEach((body, rootIndex) => {
    const eligibleIds = new Set(
      [...tempById.keys()].filter(id => (
        owners.get(id)?.size === 1 && owners.get(id).has(rootIndex)
      ))
    );
    const intervals = tempIntervals(body, eligibleIds)
      .sort((left, right) => left.start - right.start || left.end - right.end);
    const slots = [];
    for (const interval of intervals) {
      const variable = tempById.get(interval.id);
      const reusable = slots
        .filter(slot => (
          slot.end < interval.start &&
          Object.is(slot.variable.initial, variable.initial)
        ))
        .sort((left, right) => left.end - right.end)[0];
      if (reusable) {
        aliases.set(variable.id, reusable.variable);
        reusable.end = interval.end;
      } else {
        slots.push({variable, end: interval.end});
      }
    }
  });
  if (!aliases.size) return;

  project.scripts = project.scripts.map(script => ({
    ...script,
    body: rewriteVariables(script.body, aliases)
  }));
  project.procedures = project.procedures.map(procedure => ({
    ...procedure,
    body: rewriteVariables(procedure.body, aliases)
  }));
  project.variables = project.variables.filter(variable => !aliases.has(variable.id));
};

export const optimizeIR = project => {
  optimizeProjectBodies(project);
  inlineTrivialProcedures(project);
  removeDeadTemps(project);
  optimizeProjectBodies(project);
  coalesceTemps(project);
  optimizeProjectBodies(project);
  removeDeadTemps(project);
  return project;
};
