import {booleanLiteral, literal} from "../ir.js";

const LN2 = 0.6931471805599453;

export class RuntimeLibrary {
  constructor(ir) {
    this.ir = ir;
    this.helpers = new Map();
    this.heapObjects = null;
    this.heapKeys = null;
    this.heapValues = null;
    this.classNames = null;
    this.classParents = null;
    this.nextObject = null;
    this.error = null;
    this.errorValue = null;
  }

  expr(op, inputs = {}, fields = {}, extra = {}) {
    return this.ir.expression(op, inputs, fields, extra);
  }

  stmt(op, inputs = {}, fields = {}, extra = {}) {
    return this.ir.statement(op, inputs, fields, extra);
  }

  op(opcode, leftName, left, rightName, right) {
    return this.expr(opcode, {[leftName]: left, [rightName]: right});
  }

  add(a, b) { return this.op("operator_add", "NUM1", a, "NUM2", b); }
  sub(a, b) { return this.op("operator_subtract", "NUM1", a, "NUM2", b); }
  mul(a, b) { return this.op("operator_multiply", "NUM1", a, "NUM2", b); }
  div(a, b) { return this.op("operator_divide", "NUM1", a, "NUM2", b); }
  mod(a, b) { return this.op("operator_mod", "NUM1", a, "NUM2", b); }
  eq(a, b) { return this.op("operator_equals", "OPERAND1", a, "OPERAND2", b); }
  gt(a, b) { return this.op("operator_gt", "OPERAND1", a, "OPERAND2", b); }
  lt(a, b) { return this.op("operator_lt", "OPERAND1", a, "OPERAND2", b); }
  and(a, b) { return this.op("operator_and", "OPERAND1", a, "OPERAND2", b); }
  or(a, b) { return this.op("operator_or", "OPERAND1", a, "OPERAND2", b); }
  not(a) { return this.expr("operator_not", {OPERAND: a}); }
  math(operator, value) {
    return this.expr("operator_mathop", {NUM: value}, {OPERATOR: operator});
  }
  round(value) { return this.expr("operator_round", {NUM: value}); }
  variable(variable) { return this.ir.variableExpression(variable); }
  argument(procedure, index) { return this.ir.argumentExpression(procedure.params[index]); }
  set(variable, value) { return this.ir.setVariable(variable, value); }
  change(variable, value) { return this.ir.changeVariable(variable, value); }

  controlIf(condition, body, elseBody = null) {
    return elseBody
      ? this.stmt("control_if_else", {CONDITION: condition, SUBSTACK: body, SUBSTACK2: elseBody})
      : this.stmt("control_if", {CONDITION: condition, SUBSTACK: body});
  }

  stopThisScript() {
    return this.stmt("control_stop", {}, {STOP_OPTION: "this script"});
  }

  ensureHeap() {
    if (this.heapObjects) return;
    this.heapObjects = this.ir.list("runtime:heap:objects", "__js_heap_objects", {internal: true});
    this.heapKeys = this.ir.list("runtime:heap:keys", "__js_heap_keys", {internal: true});
    this.heapValues = this.ir.list("runtime:heap:values", "__js_heap_values", {internal: true});
    this.classNames = this.ir.list("runtime:classes:names", "__js_class_names", {internal: true});
    this.classParents = this.ir.list("runtime:classes:parents", "__js_class_parents", {internal: true});
    this.nextObject = this.ir.variable(
      "runtime:heap:next",
      "__js_next_object",
      {internal: true, initial: 0}
    );
  }

  ensureErrorState() {
    if (!this.error) {
      this.error = this.ir.variable("runtime:error", "__js_error", {internal: true, initial: ""});
      this.errorValue = this.ir.variable(
        "runtime:error:value",
        "__js_error_value",
        {internal: true, initial: ""}
      );
    }
    return {error: this.error, value: this.errorValue};
  }

  listItem(list, index) {
    return this.expr("data_itemoflist", {INDEX: index}, {LIST: list.name}, {list});
  }

  listLength(list) {
    return this.expr("data_lengthoflist", {}, {LIST: list.name}, {list});
  }

  listIndexOf(list, item) {
    return this.expr("data_itemnumoflist", {ITEM: item}, {LIST: list.name}, {list});
  }

  listAdd(list, item) {
    return this.stmt("data_addtolist", {ITEM: item}, {LIST: list.name}, {list});
  }

  listReplace(list, index, item) {
    return this.stmt(
      "data_replaceitemoflist",
      {INDEX: index, ITEM: item},
      {LIST: list.name},
      {list}
    );
  }

  listDelete(list, index) {
    return this.stmt("data_deleteoflist", {INDEX: index}, {LIST: list.name}, {list});
  }

  makeReturnProcedure(key, name, params, options = {}) {
    const returnVariable = this.ir.variable(
      `return:${key}`,
      `${name}_ret`,
      {internal: options.internal !== false, initial: ""}
    );
    const procedure = this.ir.procedure(key, name, params, {
      generated: true,
      warp: options.warp !== false,
      returnVariable
    });
    return {procedure, returnVariable};
  }

  ensureObjectGet() {
    if (this.helpers.has("obj_get")) return this.helpers.get("obj_get");
    this.ensureHeap();
    const helper = this.makeReturnProcedure(
      "runtime:obj_get",
      "__js_obj_get",
      [{name: "object"}, {name: "key"}]
    );
    this.helpers.set("obj_get", helper);
    const index = this.ir.variable("runtime:obj_get:index", "__js_obj_get_index", {internal: true});
    const found = this.ir.variable("runtime:obj_get:found", "__js_obj_get_found", {internal: true});
    const objectArg = this.argument(helper.procedure, 0);
    const keyArg = this.argument(helper.procedure, 1);
    const indexValue = this.variable(index);
    const matches = this.and(
      this.eq(this.listItem(this.heapObjects, indexValue), objectArg),
      this.eq(this.listItem(this.heapKeys, indexValue), keyArg)
    );
    helper.procedure.body = [
      this.set(helper.returnVariable, literal("")),
      this.set(index, literal(1)),
      this.set(found, literal(0)),
      this.stmt("control_repeat_until", {
        CONDITION: this.or(
          this.gt(this.variable(index), this.listLength(this.heapObjects)),
          this.eq(this.variable(found), literal(1))
        ),
        SUBSTACK: [
          this.controlIf(matches, [
            this.set(helper.returnVariable, this.listItem(this.heapValues, this.variable(index))),
            this.set(found, literal(1))
          ]),
          this.change(index, literal(1))
        ]
      })
    ];
    return helper;
  }

  ensureObjectSet() {
    if (this.helpers.has("obj_set")) return this.helpers.get("obj_set");
    this.ensureHeap();
    const helper = this.makeReturnProcedure(
      "runtime:obj_set",
      "__js_obj_set",
      [{name: "object"}, {name: "key"}, {name: "value"}]
    );
    this.helpers.set("obj_set", helper);
    const index = this.ir.variable("runtime:obj_set:index", "__js_obj_set_index", {internal: true});
    const found = this.ir.variable("runtime:obj_set:found", "__js_obj_set_found", {internal: true});
    const objectArg = this.argument(helper.procedure, 0);
    const keyArg = this.argument(helper.procedure, 1);
    const valueArg = this.argument(helper.procedure, 2);
    const matches = this.and(
      this.eq(this.listItem(this.heapObjects, this.variable(index)), objectArg),
      this.eq(this.listItem(this.heapKeys, this.variable(index)), keyArg)
    );
    helper.procedure.body = [
      this.set(index, literal(1)),
      this.set(found, literal(0)),
      this.stmt("control_repeat_until", {
        CONDITION: this.or(
          this.gt(this.variable(index), this.listLength(this.heapObjects)),
          this.eq(this.variable(found), literal(1))
        ),
        SUBSTACK: [
          this.controlIf(matches, [
            this.listReplace(this.heapValues, this.variable(index), valueArg),
            this.set(found, literal(1))
          ]),
          this.change(index, literal(1))
        ]
      }),
      this.controlIf(this.not(this.eq(this.variable(found), literal(1))), [
        this.listAdd(this.heapObjects, objectArg),
        this.listAdd(this.heapKeys, keyArg),
        this.listAdd(this.heapValues, valueArg)
      ]),
      this.set(helper.returnVariable, valueArg)
    ];
    return helper;
  }

  ensureObjectDelete() {
    if (this.helpers.has("obj_delete")) return this.helpers.get("obj_delete");
    this.ensureHeap();
    const helper = this.makeReturnProcedure(
      "runtime:obj_delete",
      "__js_obj_delete",
      [{name: "object"}, {name: "key"}]
    );
    this.helpers.set("obj_delete", helper);
    const index = this.ir.variable("runtime:obj_delete:index", "__js_obj_delete_index", {internal: true});
    const found = this.ir.variable("runtime:obj_delete:found", "__js_obj_delete_found", {internal: true});
    const matches = this.and(
      this.eq(this.listItem(this.heapObjects, this.variable(index)), this.argument(helper.procedure, 0)),
      this.eq(this.listItem(this.heapKeys, this.variable(index)), this.argument(helper.procedure, 1))
    );
    helper.procedure.body = [
      this.set(index, literal(1)),
      this.set(found, literal(0)),
      this.stmt("control_repeat_until", {
        CONDITION: this.or(
          this.gt(this.variable(index), this.listLength(this.heapObjects)),
          this.eq(this.variable(found), literal(1))
        ),
        SUBSTACK: [
          this.controlIf(matches, [
            this.listDelete(this.heapObjects, this.variable(index)),
            this.listDelete(this.heapKeys, this.variable(index)),
            this.listDelete(this.heapValues, this.variable(index)),
            this.set(found, literal(1))
          ]),
          this.controlIf(this.not(this.eq(this.variable(found), literal(1))), [
            this.change(index, literal(1))
          ])
        ]
      }),
      this.set(helper.returnVariable, booleanLiteral(true))
    ];
    return helper;
  }

  ensureObjectNew() {
    if (this.helpers.has("obj_new")) return this.helpers.get("obj_new");
    this.ensureHeap();
    const setHelper = this.ensureObjectSet();
    const helper = this.makeReturnProcedure(
      "runtime:obj_new",
      "__js_new",
      [{name: "class"}]
    );
    this.helpers.set("obj_new", helper);
    helper.procedure.body = [
      this.change(this.nextObject, literal(1)),
      this.ir.call(setHelper.procedure, [
        this.variable(this.nextObject),
        literal("__class"),
        this.argument(helper.procedure, 0)
      ]),
      this.set(helper.returnVariable, this.variable(this.nextObject))
    ];
    return helper;
  }

  ensureClassParent() {
    if (this.helpers.has("class_parent")) return this.helpers.get("class_parent");
    this.ensureHeap();
    const helper = this.makeReturnProcedure(
      "runtime:class_parent",
      "__js_class_parent",
      [{name: "class"}]
    );
    this.helpers.set("class_parent", helper);
    const index = this.ir.variable("runtime:class_parent:index", "__js_class_parent_index", {internal: true});
    helper.procedure.body = [
      this.set(index, this.listIndexOf(this.classNames, this.argument(helper.procedure, 0))),
      this.set(helper.returnVariable, literal("")),
      this.controlIf(this.gt(this.variable(index), literal(0)), [
        this.set(helper.returnVariable, this.listItem(this.classParents, this.variable(index)))
      ])
    ];
    return helper;
  }

  ensureInstanceof() {
    if (this.helpers.has("instanceof")) return this.helpers.get("instanceof");
    const getHelper = this.ensureObjectGet();
    const parentHelper = this.ensureClassParent();
    const helper = this.makeReturnProcedure(
      "runtime:instanceof",
      "__js_instanceof",
      [{name: "object"}, {name: "class"}]
    );
    this.helpers.set("instanceof", helper);
    const current = this.ir.variable("runtime:instanceof:current", "__js_instanceof_current", {internal: true});
    const found = this.ir.variable("runtime:instanceof:found", "__js_instanceof_found", {internal: true});
    helper.procedure.body = [
      this.ir.call(getHelper.procedure, [this.argument(helper.procedure, 0), literal("__class")]),
      this.set(current, this.variable(getHelper.returnVariable)),
      this.set(found, literal(0)),
      this.stmt("control_repeat_until", {
        CONDITION: this.or(
          this.eq(this.variable(current), literal("")),
          this.eq(this.variable(found), literal(1))
        ),
        SUBSTACK: [
          this.controlIf(
            this.eq(this.variable(current), this.argument(helper.procedure, 1)),
            [this.set(found, literal(1))],
            [
              this.ir.call(parentHelper.procedure, [this.variable(current)]),
              this.set(current, this.variable(parentHelper.returnVariable))
            ]
          )
        ]
      }),
      this.set(helper.returnVariable, this.variable(found))
    ];
    return helper;
  }

  ensureExtrema(kind, arity) {
    const key = `${kind}:${arity}`;
    if (this.helpers.has(key)) return this.helpers.get(key);
    const comparison = kind === "max" ? this.gt.bind(this) : this.lt.bind(this);
    const fallback = kind === "max" ? -1e308 : 1e308;
    const helper = this.makeReturnProcedure(
      `runtime:math:${key}`,
      `__js_Math_${kind}_${arity}`,
      Array.from({length: arity}, (_, index) => ({name: `value${index + 1}`}))
    );
    this.helpers.set(key, helper);
    helper.procedure.body = [this.set(
      helper.returnVariable,
      arity ? this.argument(helper.procedure, 0) : literal(fallback)
    )];
    for (let index = 1; index < arity; index += 1) {
      helper.procedure.body.push(this.controlIf(
        comparison(this.argument(helper.procedure, index), this.variable(helper.returnVariable)),
        [this.set(helper.returnVariable, this.argument(helper.procedure, index))]
      ));
    }
    return helper;
  }

  ensureSumPrecise(arity) {
    const key = `sumPrecise:${arity}`;
    if (this.helpers.has(key)) return this.helpers.get(key);
    const helper = this.makeReturnProcedure(
      `runtime:math:${key}`,
      `__js_Math_sumPrecise_${arity}`,
      Array.from({length: arity}, (_, index) => ({name: `value${index + 1}`}))
    );
    this.helpers.set(key, helper);
    const sum = this.ir.variable(`${key}:sum`, `__js_${key}_sum`, {internal: true});
    const correction = this.ir.variable(`${key}:correction`, `__js_${key}_correction`, {internal: true});
    const adjusted = this.ir.variable(`${key}:adjusted`, `__js_${key}_adjusted`, {internal: true});
    const next = this.ir.variable(`${key}:next`, `__js_${key}_next`, {internal: true});
    helper.procedure.body = [
      this.set(sum, literal(0)),
      this.set(correction, literal(0))
    ];
    for (let index = 0; index < arity; index += 1) {
      helper.procedure.body.push(
        this.set(adjusted, this.sub(this.argument(helper.procedure, index), this.variable(correction))),
        this.set(next, this.add(this.variable(sum), this.variable(adjusted))),
        this.set(
          correction,
          this.sub(
            this.sub(this.variable(next), this.variable(sum)),
            this.variable(adjusted)
          )
        ),
        this.set(sum, this.variable(next))
      );
    }
    helper.procedure.body.push(this.set(helper.returnVariable, this.variable(sum)));
    return helper;
  }

  ensureUnaryMathHelper(name) {
    if (this.helpers.has(name)) return this.helpers.get(name);
    const helper = this.makeReturnProcedure(
      `runtime:math:${name}`,
      `__js_Math_${name}`,
      [{name: "x"}]
    );
    this.helpers.set(name, helper);
    const x = this.argument(helper.procedure, 0);
    if (name === "trunc") {
      helper.procedure.body = [this.controlIf(
        this.lt(x, literal(0)),
        [this.set(helper.returnVariable, this.math("ceiling", x))],
        [this.set(helper.returnVariable, this.math("floor", x))]
      )];
      return helper;
    }
    if (name === "clz32") {
      const normalized = this.ir.variable("runtime:clz32:normalized", "__js_clz32_value", {internal: true});
      helper.procedure.body = [
        this.set(normalized, this.mod(x, literal(4294967296))),
        this.controlIf(this.lt(this.variable(normalized), literal(0)), [
          this.set(normalized, this.add(this.variable(normalized), literal(4294967296)))
        ]),
        this.controlIf(
          this.eq(this.variable(normalized), literal(0)),
          [this.set(helper.returnVariable, literal(32))],
          [this.set(
            helper.returnVariable,
            this.sub(
              literal(31),
              this.math("floor", this.div(this.math("ln", this.variable(normalized)), literal(LN2)))
            )
          )]
        )
      ];
      return helper;
    }
    if (name === "fround" || name === "f16round") {
      const bits = name === "fround" ? 23 : 10;
      const minNormalExponent = name === "fround" ? -126 : -14;
      const minExponent = name === "fround" ? -149 : -24;
      const maxExponent = name === "fround" ? 127 : 15;
      const abs = this.ir.variable(`runtime:${name}:abs`, `__js_${name}_abs`, {internal: true});
      const exponent = this.ir.variable(`runtime:${name}:exponent`, `__js_${name}_exponent`, {internal: true});
      const step = this.ir.variable(`runtime:${name}:step`, `__js_${name}_step`, {internal: true});
      const sign = this.sub(this.gt(x, literal(0)), this.lt(x, literal(0)));
      const pow2 = power => this.math("e ^", this.mul(power, literal(LN2)));
      helper.procedure.body = [
        this.set(abs, this.math("abs", x)),
        this.controlIf(
          this.eq(this.variable(abs), literal(0)),
          [this.set(helper.returnVariable, literal(0))],
          [
            this.set(
              exponent,
              this.math("floor", this.div(this.math("ln", this.variable(abs)), literal(LN2)))
            ),
            this.controlIf(
              this.gt(this.variable(exponent), literal(maxExponent)),
              [this.set(helper.returnVariable, this.mul(sign, this.div(literal(1), literal(0))))],
              [
                this.controlIf(
                  this.lt(this.variable(exponent), literal(minExponent)),
                  [this.set(helper.returnVariable, literal(0))],
                  [
                    this.controlIf(
                      this.lt(this.variable(exponent), literal(minNormalExponent)),
                      [this.set(step, pow2(literal(minExponent)))],
                      [this.set(step, pow2(this.sub(this.variable(exponent), literal(bits))))]
                    ),
                    this.set(
                      helper.returnVariable,
                      this.mul(
                        sign,
                        this.mul(
                          this.round(this.div(this.variable(abs), this.variable(step))),
                          this.variable(step)
                        )
                      )
                    )
                  ]
                )
              ]
            )
          ]
        )
      ];
      return helper;
    }
    throw new Error(`Unknown unary runtime helper: ${name}`);
  }

  ensureImul() {
    if (this.helpers.has("imul")) return this.helpers.get("imul");
    const helper = this.makeReturnProcedure(
      "runtime:math:imul",
      "__js_Math_imul",
      [{name: "a"}, {name: "b"}]
    );
    this.helpers.set("imul", helper);
    const a = this.ir.variable("runtime:imul:a", "__js_imul_a", {internal: true});
    const b = this.ir.variable("runtime:imul:b", "__js_imul_b", {internal: true});
    const result = this.ir.variable("runtime:imul:result", "__js_imul_result", {internal: true});
    const normalize = value => this.mod(value, literal(4294967296));
    const aLow = this.mod(this.variable(a), literal(65536));
    const bLow = this.mod(this.variable(b), literal(65536));
    const aHigh = this.math("floor", this.div(this.variable(a), literal(65536)));
    const bHigh = this.math("floor", this.div(this.variable(b), literal(65536)));
    helper.procedure.body = [
      this.set(a, normalize(this.argument(helper.procedure, 0))),
      this.set(b, normalize(this.argument(helper.procedure, 1))),
      this.controlIf(this.lt(this.variable(a), literal(0)), [
        this.set(a, this.add(this.variable(a), literal(4294967296)))
      ]),
      this.controlIf(this.lt(this.variable(b), literal(0)), [
        this.set(b, this.add(this.variable(b), literal(4294967296)))
      ]),
      this.set(
        result,
        this.mod(
          this.add(
            this.mul(aLow, bLow),
            this.mul(
              this.add(this.mul(aHigh, bLow), this.mul(aLow, bHigh)),
              literal(65536)
            )
          ),
          literal(4294967296)
        )
      ),
      this.controlIf(this.gt(this.variable(result), literal(2147483647)), [
        this.set(result, this.sub(this.variable(result), literal(4294967296)))
      ]),
      this.set(helper.returnVariable, this.variable(result))
    ];
    return helper;
  }
}
