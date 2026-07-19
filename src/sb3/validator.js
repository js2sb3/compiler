const isPrimitive = value => (
  Array.isArray(value) &&
  Number.isInteger(value[0]) &&
  value[0] >= 4 &&
  value[0] <= 13
);

const parseJsonArray = (value, context, errors) => {
  try {
    const parsed = JSON.parse(value);
    if (!Array.isArray(parsed)) errors.push(`${context} は JSON 配列ではありません`);
    return parsed;
  } catch {
    errors.push(`${context} は正しい JSON ではありません`);
    return [];
  }
};

export const validateProject = project => {
  const errors = [];
  const warnings = [];
  if (project?.meta?.semver !== "3.0.0") errors.push("meta.semver は 3.0.0 である必要があります");
  if (!/^\d+\.\d+\.\d+(?:$|-)/.test(project?.meta?.vm ?? "")) {
    errors.push("meta.vm は semver (x.y.z または x.y.z-suffix) で始まる必要があります");
  }
  if (!Array.isArray(project?.targets) || !project.targets.length) {
    errors.push("targets がありません");
    return {valid: false, errors, warnings};
  }

  for (const target of project.targets) {
    const blocks = target.blocks ?? {};
    const variableIds = new Set(Object.keys(target.variables ?? {}));
    const listIds = new Set(Object.keys(target.lists ?? {}));
    for (const [id, block] of Object.entries(blocks)) {
      if (Array.isArray(block)) continue;
      if (block.next !== null && !blocks[block.next]) {
        errors.push(`${id}.next が存在しない block ${block.next} を参照しています`);
      } else if (
        block.next !== null &&
        !Array.isArray(blocks[block.next]) &&
        blocks[block.next].parent !== id
      ) {
        errors.push(`${id}.next の block ${block.next} が ${id} を parent に持っていません`);
      }
      if (block.parent !== null && !blocks[block.parent]) {
        errors.push(`${id}.parent が存在しない block ${block.parent} を参照しています`);
      }
      if (block.topLevel && block.parent !== null) {
        errors.push(`${id} は topLevel ですが parent が null ではありません`);
      }
      for (const [inputName, descriptor] of Object.entries(block.inputs ?? {})) {
        if (!Array.isArray(descriptor) || ![1, 2, 3].includes(descriptor[0])) {
          errors.push(`${id}.${inputName} の input descriptor が不正です`);
          continue;
        }
        for (const reference of descriptor.slice(1)) {
          if (reference === null) continue;
          if (isPrimitive(reference)) {
            if (reference[0] === 12 && !variableIds.has(reference[2])) {
              errors.push(`${id}.${inputName} の variable reporter ID ${reference[2]} が variables にありません`);
            }
            if (reference[0] === 13 && !listIds.has(reference[2])) {
              errors.push(`${id}.${inputName} の list reporter ID ${reference[2]} が lists にありません`);
            }
            continue;
          }
          if (typeof reference !== "string" || !blocks[reference]) {
            errors.push(`${id}.${inputName} が存在しない input block ${reference} を参照しています`);
          } else if (!Array.isArray(blocks[reference]) && blocks[reference].parent !== id) {
            errors.push(`${reference}.parent と入力元 ${id} が一致しません`);
          }
        }
      }
      const variableField = block.fields?.VARIABLE;
      if (variableField && !variableIds.has(variableField[1])) {
        errors.push(`${id} の VARIABLE ID ${variableField[1]} が variables にありません`);
      }
      const listField = block.fields?.LIST;
      if (listField && !listIds.has(listField[1])) {
        errors.push(`${id} の LIST ID ${listField[1]} が lists にありません`);
      }
      if (block.opcode === "procedures_prototype") {
        const ids = parseJsonArray(block.mutation?.argumentids, `${id}.argumentids`, errors);
        const names = parseJsonArray(block.mutation?.argumentnames, `${id}.argumentnames`, errors);
        const defaults = parseJsonArray(block.mutation?.argumentdefaults, `${id}.argumentdefaults`, errors);
        if (ids.length !== names.length || ids.length !== defaults.length) {
          errors.push(`${id} の procedure 引数 metadata の長さが一致しません`);
        }
        ids.forEach(argumentId => {
          if (!block.inputs?.[argumentId]) {
            errors.push(`${id} に prototype argument input ${argumentId} がありません`);
          }
        });
      }
      if (
        block.opcode === "procedures_definition" &&
        !block.inputs?.custom_block
      ) {
        errors.push(`${id} の procedure definition に custom_block input がありません`);
      }
      if (block.opcode === "procedures_call") {
        const ids = parseJsonArray(block.mutation?.argumentids, `${id}.argumentids`, errors);
        ids.forEach(argumentId => {
          if (!block.inputs?.[argumentId]) {
            errors.push(`${id} に call argument input ${argumentId} がありません`);
          }
        });
      }
    }
  }
  return {valid: errors.length === 0, errors, warnings};
};

export const assertValidProject = project => {
  const validation = validateProject(project);
  if (!validation.valid) {
    throw new Error(`生成した project.json が不正です:\n${validation.errors.join("\n")}`);
  }
  return validation;
};
