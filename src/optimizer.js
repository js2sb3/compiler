import {variableReads} from "./ir.js";

const stableExpression = expression => {
  if (!expression || typeof expression !== "object") return JSON.stringify(expression);
  if (expression.op === "data_variable") return `var:${expression.variable?.id}`;
  if (expression.op === "literal") {
    return `lit:${expression.valueType}:${JSON.stringify(expression.value)}`;
  }
  const inputs = Object.entries(expression.inputs ?? {})
    .map(([key, value]) => `${key}:${stableExpression(value)}`)
    .join(",");
  const fields = Object.entries(expression.fields ?? {})
    .map(([key, value]) => `${key}:${JSON.stringify(value)}`)
    .join(",");
  return `${expression.op}(${inputs})[${fields}]`;
};

const optimizeStatement = statement => {
  const copy = {...statement, inputs: {...(statement.inputs ?? {})}};
  for (const [name, input] of Object.entries(copy.inputs)) {
    if (Array.isArray(input)) copy.inputs[name] = optimizeBody(input);
  }
  return copy;
};

const optimizeBody = body => {
  const result = [];
  for (const original of body ?? []) {
    const statement = optimizeStatement(original);
    if (
      statement.op === "data_changevariableby" &&
      statement.inputs?.VALUE?.op === "literal" &&
      Number(statement.inputs.VALUE.value) === 0
    ) {
      continue;
    }
    const previous = result.at(-1);
    if (
      previous?.op === "data_setvariableto" &&
      statement.op === "data_setvariableto" &&
      previous.variable?.id === statement.variable?.id &&
      !variableReads(statement.inputs?.VALUE).has(statement.variable?.id)
    ) {
      result.pop();
    }
    result.push(statement);
  }
  return result;
};

const collectVariableUse = project => {
  const reads = new Set();
  const writes = new Set();
  const visitStatement = statement => {
    for (const read of variableReads({
      inputs: statement.inputs ?? {},
      arguments: statement.arguments ?? []
    })) reads.add(read);
    if (statement.variable) writes.add(statement.variable.id);
    for (const input of Object.values(statement.inputs ?? {})) {
      if (Array.isArray(input)) input.forEach(visitStatement);
    }
  };
  project.scripts.forEach(script => script.body.forEach(visitStatement));
  project.procedures.forEach(procedure => procedure.body.forEach(visitStatement));
  return {reads, writes};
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

export const optimizeIR = project => {
  project.scripts = project.scripts.map(script => ({
    ...script,
    body: optimizeBody(script.body)
  }));
  project.procedures = project.procedures.map(procedure => ({
    ...procedure,
    body: optimizeBody(procedure.body)
  }));

  const {reads, writes} = collectVariableUse(project);
  const deadIds = new Set(
    project.variables
      .filter(variable => variable.internal && !reads.has(variable.id))
      .map(variable => variable.id)
  );
  if (deadIds.size) {
    project.scripts = project.scripts.map(script => ({
      ...script,
      body: removeDeadInternalWrites(script.body, deadIds)
    }));
    project.procedures = project.procedures.map(procedure => ({
      ...procedure,
      body: removeDeadInternalWrites(procedure.body, deadIds)
    }));
    project.variables = project.variables.filter(variable => (
      !deadIds.has(variable.id) || (reads.has(variable.id) && writes.has(variable.id))
    ));
  }
  return project;
};
