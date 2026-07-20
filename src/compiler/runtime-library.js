import {booleanLiteral, literal} from "../ir.js";

const LN2 = 0.6931471805599453;
const SCRATCH_LIST_LIMIT = 200000;
const CANVAS_ARRAY_VALUE_PAGES = 64;
const CANVAS_ARRAY_METADATA_PAGES = 8;

export class RuntimeLibrary {
  constructor(ir) {
    this.ir = ir;
    this.helpers = new Map();
    this.heapObjects = null;
    this.heapKeys = null;
    this.heapValues = null;
    this.staticHeapValues = null;
    this.arrayFlags = null;
    this.arrayBases = null;
    this.arrayLengths = null;
    this.arrayCapacities = null;
    this.arrayValues = null;
    this.arrayFlagPages = [];
    this.arrayBasePages = [];
    this.arrayLengthPages = [];
    this.arrayCapacityPages = [];
    this.arrayValuePages = [];
    this.nextArrayValue = null;
    this.classNames = null;
    this.classParents = null;
    this.nextObject = null;
    this.error = null;
    this.errorValue = null;
    this.staticShapes = [];
  }

  setStaticShapes(shapes) {
    this.staticShapes = shapes;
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
    this.ensureArrayHeap();
    this.heapObjects = this.ir.list("runtime:heap:objects", "__js_heap_objects", {internal: true});
    this.heapKeys = this.ir.list("runtime:heap:keys", "__js_heap_keys", {internal: true});
    this.heapValues = this.ir.list("runtime:heap:values", "__js_heap_values", {internal: true});
    this.classNames = this.ir.list("runtime:classes:names", "__js_class_names", {internal: true});
    this.classParents = this.ir.list("runtime:classes:parents", "__js_class_parents", {internal: true});
  }

  ensureArrayHeap() {
    if (this.arrayFlags) return;
    this.arrayFlags = this.ir.list(
      "runtime:arrays:flags",
      "__js_array_flags",
      {internal: true}
    );
    this.arrayBases = this.ir.list(
      "runtime:arrays:bases",
      "__js_array_bases",
      {internal: true}
    );
    this.arrayLengths = this.ir.list(
      "runtime:arrays:lengths",
      "__js_array_lengths",
      {internal: true}
    );
    this.arrayCapacities = this.ir.list(
      "runtime:arrays:capacities",
      "__js_array_capacities",
      {internal: true}
    );
    this.arrayValues = this.ir.list(
      "runtime:arrays:values",
      "__js_array_values",
      {internal: true}
    );
    this.arrayFlagPages = [this.arrayFlags];
    this.arrayBasePages = [this.arrayBases];
    this.arrayLengthPages = [this.arrayLengths];
    this.arrayCapacityPages = [this.arrayCapacities];
    this.arrayValuePages = [this.arrayValues];
    this.nextObject = this.ir.variable(
      "runtime:heap:next",
      "__js_next_object",
      {internal: true, initial: 0}
    );
    this.nextArrayValue = this.ir.variable(
      "runtime:arrays:next_value",
      "__js_array_next_value",
      {internal: true, initial: 1}
    );
  }

  configureCanvas2DStorage() {
    this.ensureArrayHeap();
    const addPages = (pages, count, key, name) => {
      for (let index = pages.length; index < count; index += 1) {
        pages.push(this.ir.list(
          `${key}:page:${index + 1}`,
          `${name}_${index + 1}`,
          {internal: true}
        ));
      }
    };
    addPages(
      this.arrayValuePages,
      CANVAS_ARRAY_VALUE_PAGES,
      "runtime:arrays:values",
      "__js_array_values"
    );
    addPages(
      this.arrayFlagPages,
      CANVAS_ARRAY_METADATA_PAGES,
      "runtime:arrays:flags",
      "__js_array_flags"
    );
    addPages(
      this.arrayBasePages,
      CANVAS_ARRAY_METADATA_PAGES,
      "runtime:arrays:bases",
      "__js_array_bases"
    );
    addPages(
      this.arrayLengthPages,
      CANVAS_ARRAY_METADATA_PAGES,
      "runtime:arrays:lengths",
      "__js_array_lengths"
    );
    addPages(
      this.arrayCapacityPages,
      CANVAS_ARRAY_METADATA_PAGES,
      "runtime:arrays:capacities",
      "__js_array_capacities"
    );
  }

  ensureStaticHeap() {
    if (this.staticHeapValues) return;
    this.staticHeapValues = this.ir.list(
      "runtime:heap:static:values",
      "__js_static_values",
      {internal: true}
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

  listDeleteAll(list) {
    return this.stmt("data_deletealloflist", {}, {LIST: list.name}, {list});
  }

  resetState() {
    const body = this.ir.lists
      .filter(list => list.internal)
      .map(list => this.listDeleteAll(list));
    if (this.nextObject) {
      body.push(this.set(this.nextObject, literal(0)));
    }
    if (this.nextArrayValue) {
      body.push(this.set(this.nextArrayValue, literal(1)));
    }
    if (this.error) {
      body.push(this.set(this.error, literal("")));
    }
    if (this.errorValue) {
      body.push(this.set(this.errorValue, literal("")));
    }
    return body;
  }

  staticObjectIndex(object, slot) {
    return this.add(this.sub(literal(0), object), literal(slot));
  }

  staticObjectGet(object, slot) {
    this.ensureStaticHeap();
    return this.listItem(this.staticHeapValues, this.staticObjectIndex(object, slot));
  }

  staticObjectSet(object, slot, value) {
    this.ensureStaticHeap();
    return this.listReplace(
      this.staticHeapValues,
      this.staticObjectIndex(object, slot),
      value
    );
  }

  pagedListLocation(index) {
    const zeroBased = this.sub(index, literal(1));
    return {
      page: this.math(
        "floor",
        this.div(zeroBased, literal(SCRATCH_LIST_LIMIT))
      ),
      local: this.add(
        this.mod(zeroBased, literal(SCRATCH_LIST_LIMIT)),
        literal(1)
      )
    };
  }

  pagedListBranch(pages, index, makeLeaf) {
    const {page, local} = this.pagedListLocation(index);
    const build = (start, end) => {
      if (end - start === 1) return makeLeaf(pages[start], local);
      const middle = Math.floor((start + end) / 2);
      return this.controlIf(
        this.lt(page, literal(middle)),
        [build(start, middle)],
        [build(middle, end)]
      );
    };
    return build(0, pages.length);
  }

  pagedNumericItem(pages, index) {
    if (pages.length === 1) {
      return this.listItem(pages[0], index);
    }
    const {page, local} = this.pagedListLocation(index);
    let value = literal(0);
    for (let pageIndex = 0; pageIndex < pages.length; pageIndex += 1) {
      value = this.add(
        value,
        this.mul(
          this.eq(page, literal(pageIndex)),
          this.listItem(pages[pageIndex], local)
        )
      );
    }
    return value;
  }

  ensurePagedNumericGet(key, name, pages) {
    if (this.helpers.has(key)) return this.helpers.get(key);
    const helper = this.makeReturnProcedure(
      `runtime:${key}`,
      name,
      [{name: "index"}]
    );
    this.helpers.set(key, helper);
    const index = this.argument(helper.procedure, 0);
    helper.procedure.body = [
      this.set(helper.returnVariable, literal(0)),
      this.pagedListBranch(
        pages,
        index,
        (list, local) => this.set(
          helper.returnVariable,
          this.listItem(list, local)
        )
      )
    ];
    return helper;
  }

  ensureArrayFlagGet() {
    this.ensureArrayHeap();
    return this.ensurePagedNumericGet(
      "array_flag_get",
      "__js_array_flag_get",
      this.arrayFlagPages
    );
  }

  ensureArrayBaseGet() {
    this.ensureArrayHeap();
    return this.ensurePagedNumericGet(
      "array_base_get",
      "__js_array_base_get",
      this.arrayBasePages
    );
  }

  ensureArrayLengthGet() {
    this.ensureArrayHeap();
    return this.ensurePagedNumericGet(
      "array_length_get",
      "__js_array_length_get",
      this.arrayLengthPages
    );
  }

  ensureArrayCapacityGet() {
    this.ensureArrayHeap();
    return this.ensurePagedNumericGet(
      "array_capacity_get",
      "__js_array_capacity_get",
      this.arrayCapacityPages
    );
  }

  pagedListReplace(pages, index, value) {
    return this.pagedListBranch(
      pages,
      index,
      (list, local) => this.listReplace(list, local, value)
    );
  }

  pagedListAppend(pages, index, value) {
    return this.pagedListBranch(
      pages,
      index,
      list => this.listAdd(list, value)
    );
  }

  arrayFlag(object) {
    this.ensureArrayHeap();
    return this.pagedNumericItem(this.arrayFlagPages, object);
  }

  arrayBase(object) {
    this.ensureArrayHeap();
    return this.pagedNumericItem(this.arrayBasePages, object);
  }

  arrayLength(object) {
    this.ensureArrayHeap();
    return this.pagedNumericItem(this.arrayLengthPages, object);
  }

  arrayCapacity(object) {
    this.ensureArrayHeap();
    return this.pagedNumericItem(this.arrayCapacityPages, object);
  }

  arrayIndex(object, index) {
    return this.add(this.arrayBase(object), index);
  }

  ensureArrayStorageGet() {
    if (this.helpers.has("array_storage_get")) {
      return this.helpers.get("array_storage_get");
    }
    this.ensureArrayHeap();
    const helper = this.makeReturnProcedure(
      "runtime:array_storage_get",
      "__js_array_storage_get",
      [{name: "index"}]
    );
    this.helpers.set("array_storage_get", helper);
    const index = this.argument(helper.procedure, 0);
    helper.procedure.body = [
      this.set(helper.returnVariable, literal("")),
      this.pagedListBranch(
        this.arrayValuePages,
        index,
        (list, local) => this.set(
          helper.returnVariable,
          this.listItem(list, local)
        )
      )
    ];
    return helper;
  }

  ensureArrayStorageSet() {
    if (this.helpers.has("array_storage_set")) {
      return this.helpers.get("array_storage_set");
    }
    this.ensureArrayHeap();
    const procedure = this.ir.procedure(
      "runtime:array_storage_set",
      "__js_array_storage_set",
      [{name: "index"}, {name: "value"}],
      {generated: true, warp: true}
    );
    const helper = {procedure};
    this.helpers.set("array_storage_set", helper);
    const index = this.argument(procedure, 0);
    const value = this.argument(procedure, 1);
    procedure.body = [
      this.pagedListBranch(
        this.arrayValuePages,
        index,
        (list, local) => this.controlIf(
          this.gt(local, this.listLength(list)),
          [this.listAdd(list, value)],
          [this.listReplace(list, local, value)]
        )
      )
    ];
    return helper;
  }

  appendObjectMetadata(isArray) {
    this.ensureArrayHeap();
    const object = this.variable(this.nextObject);
    return [
      this.pagedListAppend(
        this.arrayFlagPages,
        object,
        literal(isArray ? 1 : 0)
      ),
      this.pagedListAppend(this.arrayBasePages, object, literal(0)),
      this.pagedListAppend(this.arrayLengthPages, object, literal(0)),
      this.pagedListAppend(this.arrayCapacityPages, object, literal(0))
    ];
  }

  ensureStaticObjectGet(shape) {
    const key = `static_obj_get:${shape.id}`;
    if (this.helpers.has(key)) return this.helpers.get(key);
    const helper = this.makeReturnProcedure(
      `runtime:${key}`,
      `__js_static_obj_get_${shape.id}`,
      [{name: "object"}, {name: "key"}]
    );
    this.helpers.set(key, helper);
    const objectArg = this.argument(helper.procedure, 0);
    const keyArg = this.argument(helper.procedure, 1);
    helper.procedure.body = [this.set(helper.returnVariable, literal(""))];
    for (const property of shape.properties) {
      helper.procedure.body.push(this.controlIf(
        this.eq(keyArg, literal(property)),
        [this.set(
          helper.returnVariable,
          this.staticObjectGet(objectArg, shape.slots.get(property))
        )]
      ));
    }
    return helper;
  }

  ensureStaticObjectSet(shape) {
    const key = `static_obj_set:${shape.id}`;
    if (this.helpers.has(key)) return this.helpers.get(key);
    const helper = this.makeReturnProcedure(
      `runtime:${key}`,
      `__js_static_obj_set_${shape.id}`,
      [{name: "object"}, {name: "key"}, {name: "value"}]
    );
    this.helpers.set(key, helper);
    const objectArg = this.argument(helper.procedure, 0);
    const keyArg = this.argument(helper.procedure, 1);
    const valueArg = this.argument(helper.procedure, 2);
    for (const property of shape.properties) {
      helper.procedure.body.push(this.controlIf(
        this.eq(keyArg, literal(property)),
        [this.staticObjectSet(objectArg, shape.slots.get(property), valueArg)]
      ));
    }
    helper.procedure.body.push(this.set(helper.returnVariable, valueArg));
    return helper;
  }

  ensureStaticObjectDelete(shape) {
    const key = `static_obj_delete:${shape.id}`;
    if (this.helpers.has(key)) return this.helpers.get(key);
    const helper = this.makeReturnProcedure(
      `runtime:${key}`,
      `__js_static_obj_delete_${shape.id}`,
      [{name: "object"}, {name: "key"}]
    );
    this.helpers.set(key, helper);
    const objectArg = this.argument(helper.procedure, 0);
    const keyArg = this.argument(helper.procedure, 1);
    for (const property of shape.properties) {
      helper.procedure.body.push(this.controlIf(
        this.eq(keyArg, literal(property)),
        [this.staticObjectSet(objectArg, shape.slots.get(property), literal(""))]
      ));
    }
    helper.procedure.body.push(this.set(helper.returnVariable, booleanLiteral(true)));
    return helper;
  }

  staticObjectGetStatements(object, key, returnVariable) {
    const shapeId = this.staticObjectGet(object, 0);
    const body = [];
    for (const shape of this.staticShapes) {
      for (const property of shape.properties) {
        body.push(this.controlIf(
          this.and(
            this.eq(shapeId, literal(shape.id)),
            this.eq(key, literal(property))
          ),
          [this.set(
            returnVariable,
            this.staticObjectGet(object, shape.slots.get(property))
          )]
        ));
      }
    }
    return body;
  }

  staticObjectSetStatements(object, key, value) {
    const shapeId = this.staticObjectGet(object, 0);
    const body = [];
    for (const shape of this.staticShapes) {
      for (const property of shape.properties) {
        body.push(this.controlIf(
          this.and(
            this.eq(shapeId, literal(shape.id)),
            this.eq(key, literal(property))
          ),
          [this.staticObjectSet(object, shape.slots.get(property), value)]
        ));
      }
    }
    return body;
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

  ensureArrayReserve() {
    if (this.helpers.has("array_reserve")) return this.helpers.get("array_reserve");
    this.ensureArrayHeap();
    const storageGet = this.ensureArrayStorageGet();
    const storageSet = this.ensureArrayStorageSet();
    const baseGet = this.ensureArrayBaseGet();
    const capacityGet = this.ensureArrayCapacityGet();
    const helper = this.makeReturnProcedure(
      "runtime:array_reserve",
      "__js_array_reserve",
      [{name: "array"}, {name: "capacity"}]
    );
    this.helpers.set("array_reserve", helper);
    const oldBase = this.ir.variable(
      "runtime:array_reserve:old_base",
      "__js_array_reserve_old_base",
      {internal: true}
    );
    const oldCapacity = this.ir.variable(
      "runtime:array_reserve:old_capacity",
      "__js_array_reserve_old_capacity",
      {internal: true}
    );
    const newBase = this.ir.variable(
      "runtime:array_reserve:new_base",
      "__js_array_reserve_new_base",
      {internal: true}
    );
    const newCapacity = this.ir.variable(
      "runtime:array_reserve:new_capacity",
      "__js_array_reserve_new_capacity",
      {internal: true}
    );
    const index = this.ir.variable(
      "runtime:array_reserve:index",
      "__js_array_reserve_index",
      {internal: true}
    );
    const objectArg = this.argument(helper.procedure, 0);
    const minimumArg = this.argument(helper.procedure, 1);
    const sourceIndex = this.add(
      this.variable(oldBase),
      this.variable(index)
    );
    const destinationIndex = this.add(
      this.variable(newBase),
      this.variable(index)
    );
    const copyOrBlank = this.controlIf(
      this.lt(this.variable(index), this.variable(oldCapacity)),
      [
        this.ir.call(storageGet.procedure, [sourceIndex]),
        this.ir.call(storageSet.procedure, [
          destinationIndex,
          this.variable(storageGet.returnVariable)
        ])
      ],
      [this.ir.call(storageSet.procedure, [destinationIndex, literal("")])]
    );
    helper.procedure.body = [
      this.ir.call(baseGet.procedure, [objectArg]),
      this.set(oldBase, this.variable(baseGet.returnVariable)),
      this.ir.call(capacityGet.procedure, [objectArg]),
      this.set(oldCapacity, this.variable(capacityGet.returnVariable)),
      this.set(newBase, this.variable(oldBase)),
      this.controlIf(this.lt(this.variable(oldCapacity), minimumArg), [
        this.set(newCapacity, this.mul(this.variable(oldCapacity), literal(2))),
        this.controlIf(this.lt(this.variable(newCapacity), literal(4)), [
          this.set(newCapacity, literal(4))
        ]),
        this.controlIf(this.lt(this.variable(newCapacity), minimumArg), [
          this.set(newCapacity, minimumArg)
        ]),
        this.set(newBase, this.variable(this.nextArrayValue)),
        this.set(index, literal(0)),
        this.stmt("control_repeat_until", {
          CONDITION: this.not(this.lt(this.variable(index), this.variable(newCapacity))),
          SUBSTACK: [
            copyOrBlank,
            this.change(index, literal(1))
          ]
        }),
        this.set(
          this.nextArrayValue,
          this.add(this.variable(newBase), this.variable(newCapacity))
        ),
        this.pagedListReplace(
          this.arrayBasePages,
          objectArg,
          this.variable(newBase)
        ),
        this.pagedListReplace(
          this.arrayCapacityPages,
          objectArg,
          this.variable(newCapacity)
        )
      ]),
      this.set(helper.returnVariable, this.variable(newBase))
    ];
    return helper;
  }

  ensureArrayGet() {
    if (this.helpers.has("array_get")) return this.helpers.get("array_get");
    this.ensureArrayHeap();
    const storageGet = this.ensureArrayStorageGet();
    const baseGet = this.ensureArrayBaseGet();
    const lengthGet = this.ensureArrayLengthGet();
    const helper = this.makeReturnProcedure(
      "runtime:array_get",
      "__js_array_get",
      [{name: "array"}, {name: "index"}]
    );
    this.helpers.set("array_get", helper);
    const objectArg = this.argument(helper.procedure, 0);
    const indexArg = this.argument(helper.procedure, 1);
    const inBounds = this.and(
      this.not(this.lt(indexArg, literal(0))),
      this.lt(indexArg, this.variable(lengthGet.returnVariable))
    );
    helper.procedure.body = [
      this.set(helper.returnVariable, literal("")),
      this.ir.call(lengthGet.procedure, [objectArg]),
      this.controlIf(inBounds, [
        this.ir.call(baseGet.procedure, [objectArg]),
        this.ir.call(storageGet.procedure, [
          this.add(this.variable(baseGet.returnVariable), indexArg)
        ]),
        this.set(
          helper.returnVariable,
          this.variable(storageGet.returnVariable)
        )
      ])
    ];
    return helper;
  }

  ensureArraySet() {
    if (this.helpers.has("array_set")) return this.helpers.get("array_set");
    this.ensureArrayHeap();
    const reserve = this.ensureArrayReserve();
    const storageSet = this.ensureArrayStorageSet();
    const lengthGet = this.ensureArrayLengthGet();
    const helper = this.makeReturnProcedure(
      "runtime:array_set",
      "__js_array_set",
      [{name: "array"}, {name: "index"}, {name: "value"}]
    );
    this.helpers.set("array_set", helper);
    const objectArg = this.argument(helper.procedure, 0);
    const indexArg = this.argument(helper.procedure, 1);
    const valueArg = this.argument(helper.procedure, 2);
    helper.procedure.body = [
      this.ir.call(reserve.procedure, [
        objectArg,
        this.add(indexArg, literal(1))
      ]),
      this.ir.call(storageSet.procedure, [
        this.add(this.variable(reserve.returnVariable), indexArg),
        valueArg
      ]),
      this.ir.call(lengthGet.procedure, [objectArg]),
      this.controlIf(
        this.gt(
          this.add(indexArg, literal(1)),
          this.variable(lengthGet.returnVariable)
        ),
        [
          this.pagedListReplace(
            this.arrayLengthPages,
            objectArg,
            this.add(indexArg, literal(1))
          )
        ]
      ),
      this.set(helper.returnVariable, valueArg)
    ];
    return helper;
  }

  ensureArraySetLength() {
    if (this.helpers.has("array_set_length")) return this.helpers.get("array_set_length");
    this.ensureArrayHeap();
    const reserve = this.ensureArrayReserve();
    const helper = this.makeReturnProcedure(
      "runtime:array_set_length",
      "__js_array_set_length",
      [{name: "array"}, {name: "length"}]
    );
    this.helpers.set("array_set_length", helper);
    const objectArg = this.argument(helper.procedure, 0);
    const lengthArg = this.argument(helper.procedure, 1);
    helper.procedure.body = [
      this.ir.call(reserve.procedure, [objectArg, lengthArg]),
      this.pagedListReplace(this.arrayLengthPages, objectArg, lengthArg),
      this.set(helper.returnVariable, lengthArg)
    ];
    return helper;
  }

  ensureArrayNew() {
    if (this.helpers.has("array_new")) return this.helpers.get("array_new");
    this.ensureArrayHeap();
    const setLength = this.ensureArraySetLength();
    const helper = this.makeReturnProcedure(
      "runtime:array_new",
      "__js_array_new",
      [{name: "length"}]
    );
    this.helpers.set("array_new", helper);
    helper.procedure.body = [
      this.change(this.nextObject, literal(1)),
      ...this.appendObjectMetadata(true),
      this.ir.call(setLength.procedure, [
        this.variable(this.nextObject),
        this.argument(helper.procedure, 0)
      ]),
      this.set(helper.returnVariable, this.variable(this.nextObject))
    ];
    return helper;
  }

  ensureObjectGet() {
    if (this.helpers.has("obj_get")) return this.helpers.get("obj_get");
    this.ensureHeap();
    const arrayGet = this.ensureArrayGet();
    const flagGet = this.ensureArrayFlagGet();
    const lengthGet = this.ensureArrayLengthGet();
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
    const search = [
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
    const arrayRead = this.controlIf(
      this.eq(keyArg, literal("length")),
      [
        this.ir.call(lengthGet.procedure, [objectArg]),
        this.set(helper.returnVariable, this.variable(lengthGet.returnVariable))
      ],
      [
        this.ir.call(arrayGet.procedure, [objectArg, keyArg]),
        this.set(helper.returnVariable, this.variable(arrayGet.returnVariable))
      ]
    );
    const objectRead = this.staticShapes.length > 0
      ? [this.controlIf(
        this.lt(objectArg, literal(0)),
        this.staticObjectGetStatements(objectArg, keyArg, helper.returnVariable),
        search
      )]
      : search;
    helper.procedure.body = [
      this.set(helper.returnVariable, literal("")),
      this.ir.call(flagGet.procedure, [objectArg]),
      this.controlIf(
        this.eq(this.variable(flagGet.returnVariable), literal(1)),
        [arrayRead],
        objectRead
      )
    ];
    return helper;
  }

  ensureObjectSet() {
    if (this.helpers.has("obj_set")) return this.helpers.get("obj_set");
    this.ensureHeap();
    const arraySet = this.ensureArraySet();
    const arraySetLength = this.ensureArraySetLength();
    const flagGet = this.ensureArrayFlagGet();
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
    const search = [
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
      ])
    ];
    const arrayWrite = this.controlIf(
      this.eq(keyArg, literal("length")),
      [this.ir.call(arraySetLength.procedure, [objectArg, valueArg])],
      [this.ir.call(arraySet.procedure, [objectArg, keyArg, valueArg])]
    );
    const objectWrite = this.staticShapes.length > 0
      ? [this.controlIf(
        this.lt(objectArg, literal(0)),
        this.staticObjectSetStatements(objectArg, keyArg, valueArg),
        search
      )]
      : search;
    helper.procedure.body = [
      this.ir.call(flagGet.procedure, [objectArg]),
      this.controlIf(
        this.eq(this.variable(flagGet.returnVariable), literal(1)),
        [arrayWrite],
        objectWrite
      ),
      this.set(helper.returnVariable, valueArg)
    ];
    return helper;
  }

  ensureObjectDelete() {
    if (this.helpers.has("obj_delete")) return this.helpers.get("obj_delete");
    this.ensureHeap();
    const arraySet = this.ensureArraySet();
    const flagGet = this.ensureArrayFlagGet();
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
    const search = [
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
      })
    ];
    const objectDelete = this.staticShapes.length > 0
      ? [this.controlIf(
        this.lt(this.argument(helper.procedure, 0), literal(0)),
        this.staticObjectSetStatements(
          this.argument(helper.procedure, 0),
          this.argument(helper.procedure, 1),
          literal("")
        ),
        search
      )]
      : search;
    helper.procedure.body = [
      this.ir.call(flagGet.procedure, [this.argument(helper.procedure, 0)]),
      this.controlIf(
        this.eq(this.variable(flagGet.returnVariable), literal(1)),
        [this.controlIf(
          this.not(this.eq(this.argument(helper.procedure, 1), literal("length"))),
          [this.ir.call(arraySet.procedure, [
            this.argument(helper.procedure, 0),
            this.argument(helper.procedure, 1),
            literal("")
          ])]
        )],
        objectDelete
      ),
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
      ...this.appendObjectMetadata(false),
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

  ensureCanvas2DRenderer() {
    if (this.helpers.has("canvas2d_render")) {
      return this.helpers.get("canvas2d_render");
    }
    this.ensureArrayHeap();
    const arrayGet = this.ensureArrayGet();
    const lengthGet = this.ensureArrayLengthGet();
    const procedure = this.ir.procedure(
      "runtime:canvas2d:render",
      "__js_canvas2d_render",
      [{name: "framebuffer"}, {name: "width"}, {name: "height"}],
      {generated: true, warp: true}
    );
    const helper = {procedure};
    this.helpers.set("canvas2d_render", helper);

    const index = this.ir.variable(
      "runtime:canvas2d:index",
      "__js_canvas2d_index",
      {internal: true, initial: 0}
    );
    const framebufferLength = this.ir.variable(
      "runtime:canvas2d:length",
      "__js_canvas2d_length",
      {internal: true, initial: 0}
    );
    const framebuffer = this.argument(procedure, 0);
    const width = this.math("floor", this.argument(procedure, 1));
    const height = this.math("floor", this.argument(procedure, 2));
    const indexValue = this.variable(index);
    const column = this.mod(indexValue, width);
    const row = this.math("floor", this.div(indexValue, width));
    const hasDimensions = this.and(
      this.gt(width, literal(0)),
      this.gt(height, literal(0))
    );
    const hasPixel = this.and(
      this.lt(indexValue, this.variable(framebufferLength)),
      this.lt(indexValue, this.mul(width, height))
    );
    const onStage = this.and(
      this.lt(column, literal(480)),
      this.lt(row, literal(360))
    );

    procedure.body = [
      this.stmt("pen_setPenSizeTo", {SIZE: literal(1)}),
      this.ir.call(lengthGet.procedure, [framebuffer]),
      this.set(framebufferLength, this.variable(lengthGet.returnVariable)),
      this.set(index, literal(0)),
      this.stmt("control_repeat_until", {
        CONDITION: this.not(this.and(hasDimensions, hasPixel)),
        SUBSTACK: [
          this.controlIf(onStage, [
            this.ir.call(arrayGet.procedure, [framebuffer, indexValue]),
            this.stmt("pen_setPenColorToColor", {
              COLOR: this.variable(arrayGet.returnVariable)
            }),
            this.stmt("motion_gotoxy", {
              X: this.sub(column, literal(240)),
              Y: this.sub(literal(180), row)
            }),
            this.stmt("pen_penDown"),
            this.stmt("pen_penUp")
          ]),
          this.change(index, literal(1))
        ]
      })
    ];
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

  ensureBitwise(operator) {
    const key = `bitwise:${operator}`;
    if (this.helpers.has(key)) return this.helpers.get(key);
    const helper = this.makeReturnProcedure(
      `runtime:${key}`,
      `__js_bitwise_${operator
        .replace(">>>", "ushr")
        .replace(">>", "shr")
        .replace("<<", "shl")
        .replace("&", "and")
        .replace("|", "or")
        .replace("^", "xor")}`,
      [{name: "left"}, {name: "right"}]
    );
    this.helpers.set(key, helper);
    const left = this.ir.variable(
      `runtime:${key}:left`,
      `__js_${key}_left`,
      {internal: true}
    );
    const right = this.ir.variable(
      `runtime:${key}:right`,
      `__js_${key}_right`,
      {internal: true}
    );
    const result = this.ir.variable(
      `runtime:${key}:result`,
      `__js_${key}_result`,
      {internal: true}
    );
    const normalize = value => this.mod(
      this.math("floor", value),
      literal(4294967296)
    );
    const normalizeVariable = variable => this.controlIf(
      this.lt(this.variable(variable), literal(0)),
      [this.set(
        variable,
        this.add(this.variable(variable), literal(4294967296))
      )]
    );
    helper.procedure.body = [
      this.set(left, normalize(this.argument(helper.procedure, 0))),
      this.set(right, normalize(this.argument(helper.procedure, 1))),
      normalizeVariable(left),
      normalizeVariable(right)
    ];

    if (["<<", ">>", ">>>"].includes(operator)) {
      const count = this.ir.variable(
        `runtime:${key}:count`,
        `__js_${key}_count`,
        {internal: true}
      );
      const power = this.ir.variable(
        `runtime:${key}:power`,
        `__js_${key}_power`,
        {internal: true}
      );
      helper.procedure.body.push(
        this.set(count, this.mod(this.variable(right), literal(32))),
        this.set(power, literal(1)),
        this.stmt("control_repeat", {
          TIMES: this.variable(count),
          SUBSTACK: [
            this.set(power, this.mul(this.variable(power), literal(2)))
          ]
        })
      );
      if (operator === "<<") {
        helper.procedure.body.push(this.set(
          result,
          this.mod(
            this.mul(this.variable(left), this.variable(power)),
            literal(4294967296)
          )
        ));
      } else if (operator === ">>>") {
        helper.procedure.body.push(this.set(
          result,
          this.math(
            "floor",
            this.div(this.variable(left), this.variable(power))
          )
        ));
      } else {
        helper.procedure.body.push(
          this.controlIf(
            this.gt(this.variable(left), literal(2147483647)),
            [this.set(
              left,
              this.sub(this.variable(left), literal(4294967296))
            )]
          ),
          this.set(
            result,
            this.math(
              "floor",
              this.div(this.variable(left), this.variable(power))
            )
          )
        );
      }
    } else {
      const bit = this.ir.variable(
        `runtime:${key}:bit`,
        `__js_${key}_bit`,
        {internal: true}
      );
      const place = this.ir.variable(
        `runtime:${key}:place`,
        `__js_${key}_place`,
        {internal: true}
      );
      const leftBit = this.mod(
        this.math("floor", this.div(this.variable(left), this.variable(place))),
        literal(2)
      );
      const rightBit = this.mod(
        this.math("floor", this.div(this.variable(right), this.variable(place))),
        literal(2)
      );
      const selected = operator === "&"
        ? this.and(this.eq(leftBit, literal(1)), this.eq(rightBit, literal(1)))
        : operator === "|"
          ? this.or(this.eq(leftBit, literal(1)), this.eq(rightBit, literal(1)))
          : this.not(this.eq(leftBit, rightBit));
      helper.procedure.body.push(
        this.set(result, literal(0)),
        this.set(bit, literal(0)),
        this.set(place, literal(1)),
        this.stmt("control_repeat", {
          TIMES: literal(32),
          SUBSTACK: [
            this.controlIf(selected, [
              this.change(result, this.variable(place))
            ]),
            this.change(bit, literal(1)),
            this.set(place, this.mul(this.variable(place), literal(2)))
          ]
        })
      );
    }
    if (operator !== ">>>") {
      helper.procedure.body.push(this.controlIf(
        this.gt(this.variable(result), literal(2147483647)),
        [this.set(
          result,
          this.sub(this.variable(result), literal(4294967296))
        )]
      ));
    }
    helper.procedure.body.push(
      this.set(helper.returnVariable, this.variable(result))
    );
    return helper;
  }
}
