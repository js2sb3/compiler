import path from "node:path";
import {DiagnosticBag} from "../diagnostics.js";
import {IRProject, booleanLiteral, literal} from "../ir.js";
import {sanitizeName} from "../ids.js";
import {Scope} from "./scope.js";
import {RuntimeLibrary} from "./runtime-library.js";

const MATH_CONSTANTS = {
  E: 2.71828182846,
  LN10: 2.3025850929940457,
  LN2: 0.6931471805599453,
  LOG10E: 0.4342944819032518,
  LOG2E: 1.4426950408889634,
  PI: 3.1415926535897932,
  SQRT1_2: 0.7071067811865475,
  SQRT2: 1.4142135623730951
};

const BINARY_OPS = {
  "-": ["operator_subtract", "NUM1", "NUM2"],
  "*": ["operator_multiply", "NUM1", "NUM2"],
  "/": ["operator_divide", "NUM1", "NUM2"],
  "%": ["operator_mod", "NUM1", "NUM2"],
  ">": ["operator_gt", "OPERAND1", "OPERAND2"],
  "<": ["operator_lt", "OPERAND1", "OPERAND2"],
  "==": ["operator_equals", "OPERAND1", "OPERAND2"]
};

const assignmentOperator = operator => operator.slice(0, -1);

const declaredNames = declaration => {
  if (!declaration) return [];
  if (declaration.type === "VariableDeclaration") {
    return declaration.declarations.flatMap(item => item.id.type === "Identifier" ? [item.id.name] : []);
  }
  if (
    declaration.type === "FunctionDeclaration" ||
    declaration.type === "ClassDeclaration"
  ) {
    return declaration.id ? [declaration.id.name] : [];
  }
  return [];
};

const isFunctionNode = node => (
  node?.type === "FunctionDeclaration" ||
  node?.type === "FunctionExpression" ||
  node?.type === "ArrowFunctionExpression"
);

const containsNodeType = (node, wanted, options = {}) => {
  let found = false;
  const visit = (value, root = false) => {
    if (found || !value || typeof value !== "object") return;
    if (wanted.has(value.type)) {
      found = true;
      return;
    }
    if (!root && isFunctionNode(value)) return;
    if (options.skipLoops && !root && (
      value.type === "ForStatement" ||
      value.type === "ForInStatement" ||
      value.type === "ForOfStatement" ||
      value.type === "WhileStatement" ||
      value.type === "DoWhileStatement"
    )) return;
    for (const child of Object.values(value)) {
      if (Array.isArray(child)) child.forEach(item => visit(item));
      else visit(child);
    }
  };
  visit(node, true);
  return found;
};

const propertyName = node => {
  if (!node) return null;
  if (!node.computed && node.property?.type === "Identifier") return node.property.name;
  if (node.property?.type === "Literal") return String(node.property.value);
  return null;
};

const objectPropertyName = property => {
  if (
    !property ||
    property.type === "SpreadElement" ||
    property.kind !== "init" ||
    property.method
  ) return null;
  if (property.computed) {
    if (property.key?.type !== "Literal" || property.key.value === null) return null;
    if (!["string", "number", "boolean"].includes(typeof property.key.value)) return null;
    return String(property.key.value);
  }
  if (property.key?.type === "Identifier") return property.key.name;
  if (property.key?.type === "Literal") return String(property.key.value);
  return null;
};

const astChildren = node => {
  const children = [];
  for (const [key, value] of Object.entries(node ?? {})) {
    if (key === "loc" || key === "start" || key === "end") continue;
    if (Array.isArray(value)) {
      for (const item of value) {
        if (item?.type) children.push(item);
      }
    } else if (value?.type) {
      children.push(value);
    }
  }
  return children;
};

const isNonReferenceIdentifier = (node, parent) => {
  if (!parent) return false;
  if (
    parent.type === "MemberExpression" &&
    parent.property === node &&
    !parent.computed
  ) return true;
  if (
    (parent.type === "Property" ||
      parent.type === "MethodDefinition" ||
      parent.type === "PropertyDefinition" ||
      parent.type === "FieldDefinition") &&
    parent.key === node &&
    !parent.computed &&
    !parent.shorthand
  ) return true;
  if (
    (parent.type === "LabeledStatement" ||
      parent.type === "BreakStatement" ||
      parent.type === "ContinueStatement") &&
    parent.label === node
  ) return true;
  if (parent.type === "ExportSpecifier" && parent.exported === node) return true;
  if (parent.type === "ImportSpecifier" && parent.imported === node) return true;
  return false;
};

const staticExpressionType = node => {
  if (!node) return null;
  if (node.type === "Literal") return node.value === null ? "null" : typeof node.value;
  if (node.type === "Identifier") {
    if (node.name === "undefined") return "undefined";
    if (node.name === "NaN" || node.name === "Infinity") return "number";
  }
  if (node.type === "TemplateLiteral") return "string";
  if (node.type === "ArrayExpression") return "array";
  if (node.type === "ObjectExpression" || node.type === "NewExpression") return "object";
  return null;
};

const isDefinitelyNumericIndex = node => {
  if (!node) return false;
  if (node.type === "Literal") return typeof node.value === "number";
  if (
    node.type === "UnaryExpression" &&
    (node.operator === "+" || node.operator === "-")
  ) return isDefinitelyNumericIndex(node.argument);
  if (
    node.type === "BinaryExpression" &&
    ["+", "-", "*", "/", "%", "**"].includes(node.operator)
  ) {
    return (
      isDefinitelyNumericIndex(node.left) ||
      isDefinitelyNumericIndex(node.right)
    );
  }
  return false;
};

const intrinsicFunction = node => {
  if (
    node?.params?.length !== 1 ||
    node.params[0].type !== "Identifier" ||
    node.body?.type !== "BlockStatement" ||
    node.body.body.length !== 3
  ) return null;
  const [declaration, loop, returned] = node.body.body;
  if (
    declaration.type !== "VariableDeclaration" ||
    declaration.declarations.length !== 1
  ) return null;
  const declarator = declaration.declarations[0];
  if (
    declarator.id?.type !== "Identifier" ||
    declarator.init?.type !== "Literal" ||
    Number(declarator.init.value) !== 0
  ) return null;
  const textName = node.params[0].name;
  const lengthName = declarator.id.name;
  const test = loop.type === "WhileStatement" ? loop.test : null;
  const charAt = test?.type === "BinaryExpression" &&
    (test.operator === "!==" || test.operator === "!=") &&
    test.left?.type === "CallExpression" &&
    test.left.callee?.type === "MemberExpression" &&
    !test.left.callee.computed &&
    test.left.callee.object?.type === "Identifier" &&
    test.left.callee.object.name === textName &&
    test.left.callee.property?.type === "Identifier" &&
    test.left.callee.property.name === "charAt" &&
    test.left.arguments?.length === 1 &&
    test.left.arguments[0].type === "Identifier" &&
    test.left.arguments[0].name === lengthName &&
    test.right?.type === "Literal" &&
    test.right.value === "";
  const loopStatement = loop?.body?.type === "BlockStatement" &&
    loop.body.body.length === 1
    ? loop.body.body[0]
    : null;
  const increment = loopStatement?.type === "ExpressionStatement"
    ? loopStatement.expression
    : null;
  const incrementsLength = (
    increment?.type === "UpdateExpression" &&
    increment.operator === "++" &&
    increment.argument?.type === "Identifier" &&
    increment.argument.name === lengthName
  ) || (
    increment?.type === "AssignmentExpression" &&
    increment.operator === "=" &&
    increment.left?.type === "Identifier" &&
    increment.left.name === lengthName &&
    increment.right?.type === "BinaryExpression" &&
    increment.right.operator === "+" &&
    increment.right.left?.type === "Identifier" &&
    increment.right.left.name === lengthName &&
    increment.right.right?.type === "Literal" &&
    Number(increment.right.right.value) === 1
  );
  const returnsLength = (
    returned.type === "ReturnStatement" &&
    returned.argument?.type === "Identifier" &&
    returned.argument.name === lengthName
  );
  return charAt && incrementsLength && returnsLength ? "string_length" : null;
};

export class JavaScriptToIRCompiler {
  constructor(graph, options = {}) {
    this.graph = graph;
    this.options = options;
    this.diagnostics = graph.diagnostics ?? new DiagnosticBag();
    this.ir = new IRProject(graph.entry?.path ?? options.filename ?? "project");
    this.runtime = new RuntimeLibrary(this.ir);
    this.moduleScopes = new Map();
    this.moduleExports = new Map();
    this.nodeBindings = new WeakMap();
    this.staticObjectShapes = new WeakMap();
    this.staticClassInstances = new WeakMap();
    this.staticShapes = [];
    this.functionJobs = [];
    this.classJobs = [];
    this.classes = new Map();
    this.dispatchers = new Map();
    this.declarationCounts = new Map();
    this.scopeCounter = 0;
    this.tempCounter = 0;
    this.loopCounter = 0;
    this.tryCounter = 0;
    this.currentModule = null;
  }

  compile() {
    this.countDeclarations();
    this.createModuleScopes();
    this.registerTopLevelDeclarations();
    this.linkExports();
    this.linkImports();
    this.resolveClassInheritance();
    this.discoverStaticObjects();
    this.discoverStaticFunctionValues();
    this.discoverStaticClasses();
    this.runtime.setStaticShapes(this.staticShapes);
    if (this.usesCanvas2D()) {
      this.runtime.configureCanvas2DStorage();
    }
    this.compileFunctionJobs();
    this.compileClassJobs();

    const topLevelBody = [];
    for (const moduleRecord of this.graph.modules) {
      this.currentModule = moduleRecord;
      const scope = this.moduleScopes.get(moduleRecord);
      const context = this.makeContext(scope, {module: moduleRecord});
      topLevelBody.push(...this.compileModuleBody(moduleRecord, context));
    }
    this.finalizeDispatchers();
    const classInitialization = this.runtime.helpers.has("instanceof")
      ? this.emitClassTableInitialization()
      : [];
    const runtimeReset = this.runtime.resetState();
    this.ir.eventScript([
      ...runtimeReset,
      ...classInitialization,
      ...topLevelBody
    ]);
    this.ir.classes = [...this.classes.values()].map(info => ({
      name: info.name,
      parent: info.parent?.name ?? "",
      methods: [...info.methods.keys()]
    }));
    this.ir.meta.modules = this.graph.modules.map(module => module.path);
    this.ir.meta.staticObjectShapes = this.staticShapes.map(shape => ({
      id: shape.id,
      properties: shape.properties,
      ...(shape.classInfo ? {class: shape.classInfo.name} : {})
    }));
    this.diagnostics.throwIfErrors();
    return {ir: this.ir, diagnostics: this.diagnostics.items};
  }

  usesCanvas2D() {
    let found = false;
    const visit = node => {
      if (found || !node?.type) return;
      if (node.type === "CallExpression") {
        if (
          node.callee.type === "Identifier" &&
          (node.callee.name === "canvas2d" || node.callee.name === "renderCanvas2D")
        ) {
          found = true;
          return;
        }
        if (
          node.callee.type === "MemberExpression" &&
          node.callee.object.type === "Identifier" &&
          (node.callee.object.name === "canvas2d" || node.callee.object.name === "Canvas2D") &&
          (propertyName(node.callee) === "render" || propertyName(node.callee) === "draw")
        ) {
          found = true;
          return;
        }
      }
      for (const child of astChildren(node)) visit(child);
    };
    for (const moduleRecord of this.graph.modules) visit(moduleRecord.ast);
    return found;
  }

  countDeclarations() {
    for (const moduleRecord of this.graph.modules) {
      for (const original of moduleRecord.ast.body) {
        const node = original.declaration ?? original;
        for (const name of declaredNames(node)) {
          this.declarationCounts.set(name, (this.declarationCounts.get(name) ?? 0) + 1);
        }
      }
    }
  }

  createModuleScopes() {
    for (const moduleRecord of this.graph.modules) {
      this.moduleScopes.set(
        moduleRecord,
        new Scope(moduleRecord.name, null, {kind: "module", module: moduleRecord})
      );
      this.moduleExports.set(moduleRecord, new Map());
    }
  }

  qualifiedName(moduleRecord, name) {
    return (this.declarationCounts.get(name) ?? 0) > 1
      ? `${moduleRecord.name}::${name}`
      : name;
  }

  registerTopLevelDeclarations() {
    for (const moduleRecord of this.graph.modules) {
      this.currentModule = moduleRecord;
      const scope = this.moduleScopes.get(moduleRecord);
      for (const original of moduleRecord.ast.body) {
        if (original.type === "ExportDefaultDeclaration" && !original.declaration.id && (
          isFunctionNode(original.declaration) ||
          original.declaration.type === "ClassExpression"
        )) {
          const syntheticName = "default";
          if (isFunctionNode(original.declaration)) {
            const binding = this.registerFunction(
              syntheticName,
              original.declaration,
              scope,
              moduleRecord,
              {preferredName: this.qualifiedName(moduleRecord, "default")}
            );
            this.nodeBindings.set(original.declaration, binding);
          } else {
            const binding = this.registerClass(
              syntheticName,
              original.declaration,
              scope,
              moduleRecord,
              {preferredName: this.qualifiedName(moduleRecord, "default")}
            );
            this.nodeBindings.set(original.declaration, binding);
          }
          continue;
        }
        const node = original.declaration ?? original;
        this.registerDeclaration(node, scope, moduleRecord);
      }
    }
  }

  registerDeclaration(node, scope, moduleRecord) {
    if (!node) return;
    if (node.type === "FunctionDeclaration" && node.id) {
      this.registerFunction(node.id.name, node, scope, moduleRecord);
      return;
    }
    if (node.type === "ClassDeclaration" && node.id) {
      this.registerClass(node.id.name, node, scope, moduleRecord);
      return;
    }
    if (node.type !== "VariableDeclaration") return;
    for (const declaration of node.declarations) {
      if (declaration.id.type !== "Identifier") {
        this.diagnostics.error("分割代入の宣言は未対応です", declaration, moduleRecord.path);
        continue;
      }
      const name = declaration.id.name;
      if (isFunctionNode(declaration.init)) {
        const binding = this.registerFunction(name, declaration.init, scope, moduleRecord);
        this.nodeBindings.set(declaration, binding);
      } else if (declaration.init?.type === "ClassExpression") {
        const binding = this.registerClass(name, declaration.init, scope, moduleRecord);
        this.nodeBindings.set(declaration, binding);
      } else {
        const binding = this.defineVariable(
          scope,
          name,
          node.kind,
          `${moduleRecord.id}:top:${name}`,
          this.qualifiedName(moduleRecord, name)
        );
        binding.staticType = staticExpressionType(declaration.init);
        this.nodeBindings.set(declaration, binding);
      }
    }
  }

  defineVariable(scope, name, kind, key, explicitName = null) {
    const existing = scope.lookupOwn(name);
    if (existing) return existing;
    let preferred;
    if (explicitName) {
      preferred = kind === "var" ? `var_${explicitName}` :
        kind === "const" ? `const_${explicitName}` :
        `${sanitizeName(scope.name)}_${explicitName}`;
    } else if (kind === "var") {
      preferred = `var_${name}`;
    } else if (kind === "const") {
      preferred = `const_${name}`;
    } else if (kind === "param") {
      preferred = `${sanitizeName(scope.name)}_${name}`;
    } else {
      preferred = `${sanitizeName(scope.name)}_${name}`;
    }
    const variable = this.ir.variable(key, preferred, {
      kind,
      initial: "",
      internal: kind === "temp" || kind === "control"
    });
    return scope.define(name, {type: "variable", name, kind, variable});
  }

  registerFunction(name, node, scope, moduleRecord, options = {}) {
    const existing = scope.lookupOwn(name);
    if (existing) return existing;
    const preferredName = options.preferredName ?? this.qualifiedName(moduleRecord, name);
    const params = [];
    for (const param of node.params ?? []) {
      const target = param.type === "AssignmentPattern" ? param.left : param;
      if (target.type !== "Identifier") {
        this.diagnostics.error("関数引数は単純な識別子だけ対応しています", param, moduleRecord.path);
        params.push({name: `arg${params.length + 1}`});
      } else {
        params.push({
          name: target.name,
          default: param.type === "AssignmentPattern" && param.right.type === "Literal"
            ? param.right.value
            : ""
        });
      }
    }
    const returnVariable = this.ir.variable(
      `return:${moduleRecord.id}:${name}`,
      `${sanitizeName(preferredName)}_ret`,
      {kind: "return", initial: "", internal: false}
    );
    const procedure = this.ir.procedure(
      `function:${moduleRecord.id}:${name}`,
      preferredName,
      params,
      {
        sourceName: name,
        warp: !node.async && !containsNodeType(node.body, new Set(["AwaitExpression"])),
        returnVariable
      }
    );
    const binding = {
      type: "function",
      name,
      procedure,
      returnVariable,
      node,
      module: moduleRecord,
      async: Boolean(node.async),
      intrinsic: intrinsicFunction(node)
    };
    if (node.async) {
      this.diagnostics.warn(
        `async function ${name} は Promise を生成せず、await を同期的に評価します`,
        node,
        moduleRecord.path
      );
    }
    scope.define(name, binding);
    this.nodeBindings.set(node, binding);
    this.functionJobs.push({binding, node, parentScope: scope, module: moduleRecord});
    return binding;
  }

  registerClass(name, node, scope, moduleRecord, options = {}) {
    const existing = scope.lookupOwn(name);
    if (existing) return existing;
    const className = options.preferredName ?? this.qualifiedName(moduleRecord, name);
    const info = {
      name: className,
      sourceName: name,
      node,
      module: moduleRecord,
      scope,
      parent: null,
      methods: new Map(),
      fields: [],
      staticObjectShape: null
    };
    const binding = {type: "class", name, classInfo: info, module: moduleRecord};
    scope.define(name, binding);
    this.classes.set(`${moduleRecord.id}:${name}`, info);
    this.nodeBindings.set(node, binding);
    for (const element of node.body?.body ?? []) {
      if (element.type === "PropertyDefinition" || element.type === "FieldDefinition") {
        info.fields.push(element);
        continue;
      }
      if (element.type !== "MethodDefinition") continue;
      const methodName = element.key.type === "Identifier"
        ? element.key.name
        : String(element.key.value);
      const isConstructor = element.kind === "constructor";
      const procedureName = isConstructor
        ? `${className}::constructor`
        : `${className}::${methodName}`;
      const params = [
        ...(!element.static ? [{name: "this"}] : []),
        ...element.value.params.map((param, index) => ({
          name: param.type === "Identifier" ? param.name : `arg${index + 1}`
        }))
      ];
      const returnVariable = this.ir.variable(
        `return:class:${moduleRecord.id}:${name}:${methodName}:${element.static}`,
        `${sanitizeName(procedureName)}_ret`,
        {kind: "return", initial: "", internal: false}
      );
      const procedure = this.ir.procedure(
        `class:${moduleRecord.id}:${name}:${methodName}:${element.static}`,
        procedureName,
        params,
        {
          sourceName: methodName,
          warp: !element.value.async && !containsNodeType(element.value.body, new Set(["AwaitExpression"])),
          returnVariable
        }
      );
      const method = {
        name: methodName,
        procedure,
        returnVariable,
        node: element.value,
        async: Boolean(element.value.async),
        static: element.static,
        constructor: isConstructor
      };
      if (element.value.async) {
        this.diagnostics.warn(
          `async method ${methodName} は Promise を生成せず、await を同期的に評価します`,
          element.value,
          moduleRecord.path
        );
      }
      info.methods.set(`${element.static ? "static:" : ""}${methodName}`, method);
      this.classJobs.push({info, method, module: moduleRecord});
    }
    if (!info.methods.has("constructor")) {
      const returnVariable = this.ir.variable(
        `return:class:${moduleRecord.id}:${name}:constructor`,
        `${sanitizeName(className)}_constructor_ret`,
        {kind: "return", initial: "", internal: false}
      );
      const procedure = this.ir.procedure(
        `class:${moduleRecord.id}:${name}:constructor`,
        `${className}::constructor`,
        [{name: "this"}],
        {sourceName: "constructor", returnVariable}
      );
      const method = {
        name: "constructor",
        procedure,
        returnVariable,
        node: null,
        static: false,
        constructor: true,
        generated: true
      };
      info.methods.set("constructor", method);
      this.classJobs.push({info, method, module: moduleRecord});
    }
    return binding;
  }

  linkExports() {
    for (const moduleRecord of this.graph.modules) {
      const scope = this.moduleScopes.get(moduleRecord);
      const exports = this.moduleExports.get(moduleRecord);
      for (const node of moduleRecord.ast.body) {
        if (node.type === "ExportDefaultDeclaration") {
          const declaration = node.declaration;
          let binding = this.nodeBindings.get(declaration);
          if (!binding && declaration.id) binding = scope.lookup(declaration.id.name);
          if (!binding && declaration.type !== "FunctionDeclaration" && declaration.type !== "ClassDeclaration") {
            binding = this.defineVariable(
              scope,
              "__default",
              "const",
              `${moduleRecord.id}:export:default`,
              `${moduleRecord.name}_default`
            );
            this.nodeBindings.set(node, binding);
          }
          if (binding) exports.set("default", binding);
        }
        if (node.type !== "ExportNamedDeclaration") continue;
        if (node.declaration) {
          for (const name of declaredNames(node.declaration)) {
            const binding = scope.lookup(name);
            if (binding) exports.set(name, binding);
          }
        }
        if (!node.source) {
          for (const specifier of node.specifiers) {
            const binding = scope.lookup(specifier.local.name);
            if (binding) exports.set(specifier.exported.name, binding);
          }
        }
      }
    }
    for (const moduleRecord of this.graph.modules) {
      const exports = this.moduleExports.get(moduleRecord);
      for (const node of moduleRecord.ast.body) {
        if (
          node.type !== "ExportAllDeclaration" &&
          !(node.type === "ExportNamedDeclaration" && node.source)
        ) continue;
        const dependency = moduleRecord.dependencies.get(node.source.value);
        if (!dependency) continue;
        const dependencyExports = this.moduleExports.get(dependency);
        if (node.type === "ExportAllDeclaration") {
          for (const [name, binding] of dependencyExports) {
            if (name !== "default") exports.set(name, binding);
          }
        } else {
          for (const specifier of node.specifiers) {
            const binding = dependencyExports.get(specifier.local.name);
            if (binding) exports.set(specifier.exported.name, binding);
          }
        }
      }
    }
  }

  linkImports() {
    for (const moduleRecord of this.graph.modules) {
      const scope = this.moduleScopes.get(moduleRecord);
      for (const node of moduleRecord.ast.body) {
        if (node.type !== "ImportDeclaration") continue;
        const dependency = moduleRecord.dependencies.get(node.source.value);
        if (!dependency) continue;
        const exports = this.moduleExports.get(dependency);
        for (const specifier of node.specifiers) {
          if (specifier.type === "ImportNamespaceSpecifier") {
            scope.define(specifier.local.name, {
              type: "namespace",
              name: specifier.local.name,
              exports,
              module: dependency
            });
            continue;
          }
          const importedName = specifier.type === "ImportDefaultSpecifier"
            ? "default"
            : specifier.imported.name;
          const target = exports.get(importedName);
          if (!target) {
            this.diagnostics.error(
              `${node.source.value} は ${importedName} を export していません`,
              specifier,
              moduleRecord.path
            );
          } else {
            scope.define(specifier.local.name, target);
          }
        }
      }
    }
  }

  resolveClassInheritance() {
    for (const info of this.classes.values()) {
      const superClass = info.node.superClass;
      if (!superClass) continue;
      if (superClass.type !== "Identifier") {
        this.diagnostics.error("extends はクラス識別子だけ対応しています", superClass, info.module.path);
        continue;
      }
      const binding = info.scope.lookup(superClass.name);
      if (binding?.type !== "class") {
        this.diagnostics.error(`基底クラス ${superClass.name} が見つかりません`, superClass, info.module.path);
      } else {
        info.parent = binding.classInfo;
        const constructor = info.methods.get("constructor");
        const parentConstructor = info.parent.methods.get("constructor");
        if (constructor?.generated && parentConstructor) {
          for (const parentParam of parentConstructor.procedure.params.slice(1)) {
            constructor.procedure.params.push({
              id: this.ir.ids.next(
                "argument",
                `${constructor.procedure.id}:forward:${parentParam.name}`
              ),
              name: parentParam.name,
              type: parentParam.type,
              default: parentParam.default
            });
          }
        }
      }
    }
  }

  discoverStaticObjects() {
    for (const moduleRecord of this.graph.modules) {
      const parents = new WeakMap();
      const candidates = [];
      const visit = (node, parent = null) => {
        if (!node?.type) return;
        if (parent) parents.set(node, parent);
        if (
          node.type === "VariableDeclarator" &&
          node.id?.type === "Identifier" &&
          node.init?.type === "ObjectExpression"
        ) {
          candidates.push(node);
        }
        for (const child of astChildren(node)) visit(child, node);
      };
      visit(moduleRecord.ast);
      for (const declaration of candidates) {
        const shape = this.analyzeStaticObject(declaration, moduleRecord.ast, parents);
        if (!shape) continue;
        for (const property of declaration.init.properties) {
          const type = staticExpressionType(property.value);
          if (type) shape.propertyTypes.set(objectPropertyName(property), type);
        }
        this.staticObjectShapes.set(declaration.init, shape);
        const binding = this.nodeBindings.get(declaration);
        if (binding?.type === "variable") binding.staticObjectShape = shape;
      }
    }
  }

  createStaticShape(properties) {
    const id = this.staticShapes.length + 1;
    const shape = {
      id,
      properties,
      slots: new Map(properties.map((name, index) => [name, index + 1])),
      propertyTypes: new Map()
    };
    this.staticShapes.push(shape);
    return shape;
  }

  discoverStaticFunctionValues() {
    for (const job of this.functionJobs) {
      const {binding, node} = job;
      const parameterNames = new Set(
        (node.params ?? []).map(param => (
          param.type === "AssignmentPattern" ? param.left : param
        )).filter(param => param.type === "Identifier").map(param => param.name)
      );
      const arrayEvidence = new Set();
      const incompatible = new Set();
      const visitParameters = (current, parent = null) => {
        if (!current?.type) return;
        if (current !== node && isFunctionNode(current)) return;
        if (
          current.type === "Identifier" &&
          parameterNames.has(current.name) &&
          !isNonReferenceIdentifier(current, parent)
        ) {
          if (parent?.type === "MemberExpression" && parent.object === current) {
            const name = propertyName(parent);
            if (
              name === "length" ||
              (parent.computed && isDefinitelyNumericIndex(parent.property))
            ) {
              arrayEvidence.add(current.name);
            } else if (!parent.computed) {
              incompatible.add(current.name);
            }
          }
        }
        for (const child of astChildren(current)) visitParameters(child, current);
      };
      visitParameters(node.body);
      binding.parameterStaticTypes = (node.params ?? []).map(param => {
        const target = param.type === "AssignmentPattern" ? param.left : param;
        return (
          target.type === "Identifier" &&
          arrayEvidence.has(target.name) &&
          !incompatible.has(target.name)
        ) ? "array" : null;
      });
    }

    for (const job of this.functionJobs) {
      const {binding, node} = job;
      const returns = [];
      const localArrayNames = new Set();
      (node.params ?? []).forEach((param, index) => {
        const target = param.type === "AssignmentPattern" ? param.left : param;
        if (target.type === "Identifier" && binding.parameterStaticTypes[index] === "array") {
          localArrayNames.add(target.name);
        }
      });
      const inspect = current => {
        if (!current?.type) return;
        if (current !== node && isFunctionNode(current)) return;
        if (current.type === "VariableDeclarator" && current.id?.type === "Identifier") {
          if (current.init?.type === "ArrayExpression") localArrayNames.add(current.id.name);
        }
        if (current.type === "ReturnStatement") returns.push(current.argument);
        for (const child of astChildren(current)) inspect(child);
      };
      inspect(node.body);

      const objectReturns = returns.filter(Boolean);
      if (
        objectReturns.length > 0 &&
        objectReturns.every(value => value.type === "ObjectExpression")
      ) {
        const propertyLists = objectReturns.map(value => (
          value.properties.map(objectPropertyName)
        ));
        const properties = propertyLists[0];
        const sameShape = (
          properties.every(name => name !== null) &&
          propertyLists.every(names => (
            names.length === properties.length &&
            names.every((name, index) => name === properties[index])
          ))
        );
        if (sameShape) {
          const shape = this.createStaticShape(properties);
          for (const value of objectReturns) {
            this.staticObjectShapes.set(value, shape);
            for (const property of value.properties) {
              const name = objectPropertyName(property);
              const type = staticExpressionType(property.value) ??
                (
                  property.value?.type === "Identifier" &&
                  localArrayNames.has(property.value.name)
                    ? "array"
                    : null
                );
              if (type) shape.propertyTypes.set(name, type);
            }
          }
          binding.returnStaticObjectShape = shape;
          binding.returnStaticType = "object";
        }
      }

      if (
        returns.length > 0 &&
        returns.every(value => (
          value?.type === "ArrayExpression" ||
          (value?.type === "Identifier" && localArrayNames.has(value.name))
        ))
      ) {
        binding.returnStaticType = "array";
      }
    }

    for (const {binding, node} of this.functionJobs) {
      binding.parameterStaticObjectShapes = (node.params ?? []).map(() => null);
      (node.params ?? []).forEach((param, index) => {
        if (binding.parameterStaticTypes[index] === "array") return;
        const target = param.type === "AssignmentPattern" ? param.left : param;
        if (target.type !== "Identifier") return;
        const usedProperties = new Set();
        let incompatible = false;
        const inspect = (current, parent = null) => {
          if (!current?.type || incompatible) return;
          if (current !== node && isFunctionNode(current)) return;
          if (
            current.type === "Identifier" &&
            current.name === target.name &&
            !isNonReferenceIdentifier(current, parent)
          ) {
            if (parent?.type === "MemberExpression" && parent.object === current) {
              const name = propertyName(parent);
              if (name === null) {
                incompatible = true;
                return;
              }
              if (name !== "length") usedProperties.add(name);
            }
          }
          for (const child of astChildren(current)) inspect(child, current);
        };
        inspect(node.body);
        if (incompatible || usedProperties.size === 0) return;
        const candidates = this.staticShapes.filter(shape => (
          [...usedProperties].every(name => shape.slots.has(name))
        ));
        if (candidates.length === 1) {
          binding.parameterStaticObjectShapes[index] = candidates[0];
        }
      });

      const localNames = new Set();
      const localProperties = new Map();
      const localArrayEvidence = new Set();
      const localArrayIncompatible = new Set();
      const collectLocals = current => {
        if (!current?.type) return;
        if (current !== node && isFunctionNode(current)) return;
        if (current.type === "VariableDeclarator" && current.id?.type === "Identifier") {
          localNames.add(current.id.name);
          localProperties.set(current.id.name, new Set());
        }
        for (const child of astChildren(current)) collectLocals(child);
      };
      collectLocals(node.body);
      const collectLocalUses = (current, parent = null) => {
        if (!current?.type) return;
        if (current !== node && isFunctionNode(current)) return;
        if (
          current.type === "Identifier" &&
          localNames.has(current.name) &&
          parent?.type === "MemberExpression" &&
          parent.object === current
        ) {
          const name = propertyName(parent);
          if (
            name === "length" ||
            (parent.computed && isDefinitelyNumericIndex(parent.property))
          ) {
            localArrayEvidence.add(current.name);
          } else if (!parent.computed && name !== null) {
            localArrayIncompatible.add(current.name);
            localProperties.get(current.name).add(name);
          }
        }
        for (const child of astChildren(current)) collectLocalUses(child, current);
      };
      collectLocalUses(node.body);
      binding.localStaticObjectShapes = new Map();
      binding.localStaticTypes = new Map();
      binding.localStaticArrayElementTypes = new Map();
      for (const name of localArrayEvidence) {
        if (!localArrayIncompatible.has(name)) {
          binding.localStaticTypes.set(name, "array");
        }
      }
      const collectNestedArrayUses = current => {
        if (!current?.type) return;
        if (current !== node && isFunctionNode(current)) return;
        if (
          current.type === "MemberExpression" &&
          current.computed &&
          current.object?.type === "MemberExpression" &&
          current.object.computed &&
          current.object.object?.type === "Identifier" &&
          localNames.has(current.object.object.name)
        ) {
          binding.localStaticArrayElementTypes.set(
            current.object.object.name,
            "array"
          );
        }
        for (const child of astChildren(current)) collectNestedArrayUses(child);
      };
      collectNestedArrayUses(node.body);
      for (const [name, properties] of localProperties) {
        if (properties.size === 0) continue;
        const candidates = this.staticShapes.filter(shape => (
          [...properties].every(property => shape.slots.has(property))
        ));
        if (candidates.length === 1) {
          binding.localStaticObjectShapes.set(name, candidates[0]);
        }
      }
    }

    for (const moduleRecord of this.graph.modules) {
      const scope = this.moduleScopes.get(moduleRecord);
      for (const original of moduleRecord.ast.body) {
        const statement = original.declaration ?? original;
        if (statement.type !== "VariableDeclaration") continue;
        for (const declaration of statement.declarations) {
          if (
            declaration.id?.type !== "Identifier" ||
            declaration.init?.type !== "CallExpression" ||
            declaration.init.callee.type !== "Identifier"
          ) continue;
          const variable = this.nodeBindings.get(declaration);
          const target = scope.lookup(declaration.init.callee.name);
          if (variable?.type !== "variable" || target?.type !== "function") continue;
          variable.staticType = target.returnStaticType ?? variable.staticType;
          variable.staticObjectShape =
            target.returnStaticObjectShape ??
            variable.staticObjectShape;
        }
      }
    }

    const valueInfoKey = info => {
      if (!info) return "";
      if (info.staticObjectShape) return `shape:${info.staticObjectShape.id}`;
      return info.staticType ?? "";
    };
    const valueInfo = (expression, environment, scope) => {
      if (!expression) return null;
      if (expression.type === "ArrayExpression") return {staticType: "array"};
      if (expression.type === "ObjectExpression") {
        const shape = this.staticObjectShapes.get(expression);
        return shape ? {staticType: "object", staticObjectShape: shape} : {staticType: "object"};
      }
      if (expression.type === "Identifier") {
        const local = environment.get(expression.name);
        if (local) return local;
        const resolved = scope.lookup(expression.name);
        if (resolved?.type === "variable") {
          return {
            staticType: resolved.staticType ?? null,
            staticObjectShape: resolved.staticObjectShape ?? null
          };
        }
        return null;
      }
      if (
        expression.type === "CallExpression" &&
        expression.callee.type === "Identifier"
      ) {
        const target = scope.lookup(expression.callee.name);
        if (target?.type === "function") {
          return {
            staticType: target.returnStaticType ?? null,
            staticObjectShape: target.returnStaticObjectShape ?? null
          };
        }
      }
      if (expression.type === "MemberExpression") {
        const object = valueInfo(expression.object, environment, scope);
        const name = propertyName(expression);
        if (object?.staticObjectShape && name !== null) {
          const type = object.staticObjectShape.propertyTypes?.get(name) ?? null;
          return type ? {staticType: type} : null;
        }
      }
      const type = staticExpressionType(expression);
      return type ? {staticType: type} : null;
    };
    const assignParameterInfo = (target, index, info) => {
      if (!info || !valueInfoKey(info) || target.parameterDynamic?.[index]) return false;
      const previous = {
        staticType: target.parameterStaticTypes?.[index] ?? null,
        staticObjectShape: target.parameterStaticObjectShapes?.[index] ?? null
      };
      if (!valueInfoKey(previous)) {
        target.parameterStaticTypes[index] = info.staticType ?? null;
        target.parameterStaticObjectShapes[index] = info.staticObjectShape ?? null;
        return true;
      }
      if (valueInfoKey(previous) === valueInfoKey(info)) return false;
      target.parameterDynamic ??= [];
      target.parameterDynamic[index] = true;
      target.parameterStaticTypes[index] = null;
      target.parameterStaticObjectShapes[index] = null;
      return true;
    };

    for (let iteration = 0; iteration < this.functionJobs.length + 2; iteration += 1) {
      let propagated = false;
      for (const {binding, node, parentScope} of this.functionJobs) {
        const environment = new Map();
        (node.params ?? []).forEach((param, index) => {
          const target = param.type === "AssignmentPattern" ? param.left : param;
          if (target.type !== "Identifier") return;
          const info = {
            staticType: binding.parameterStaticTypes[index] ?? null,
            staticObjectShape: binding.parameterStaticObjectShapes[index] ?? null
          };
          if (valueInfoKey(info)) environment.set(target.name, info);
        });
        for (const [name, shape] of binding.localStaticObjectShapes ?? []) {
          environment.set(name, {staticType: "object", staticObjectShape: shape});
        }
        const inspect = current => {
          if (!current?.type) return;
          if (current !== node && isFunctionNode(current)) return;
          if (current.type === "VariableDeclarator" && current.id?.type === "Identifier") {
            const info = valueInfo(current.init, environment, parentScope);
            if (valueInfoKey(info)) environment.set(current.id.name, info);
          } else if (
            current.type === "AssignmentExpression" &&
            current.operator === "=" &&
            current.left.type === "Identifier"
          ) {
            const info = valueInfo(current.right, environment, parentScope);
            if (valueInfoKey(info)) environment.set(current.left.name, info);
          } else if (
            current.type === "CallExpression" &&
            current.callee.type === "Identifier"
          ) {
            const target = parentScope.lookup(current.callee.name);
            if (target?.type === "function") {
              current.arguments.forEach((argument, index) => {
                if (argument.type === "SpreadElement") return;
                propagated = assignParameterInfo(
                  target,
                  index,
                  valueInfo(argument, environment, parentScope)
                ) || propagated;
              });
            }
          }
          for (const child of astChildren(current)) inspect(child);
        };
        inspect(node.body);
      }

      for (const moduleRecord of this.graph.modules) {
        const scope = this.moduleScopes.get(moduleRecord);
        const environment = new Map();
        const inspect = current => {
          if (!current?.type || isFunctionNode(current)) return;
          if (current.type === "VariableDeclarator" && current.id?.type === "Identifier") {
            const info = valueInfo(current.init, environment, scope);
            if (valueInfoKey(info)) environment.set(current.id.name, info);
          } else if (
            current.type === "CallExpression" &&
            current.callee.type === "Identifier"
          ) {
            const target = scope.lookup(current.callee.name);
            if (target?.type === "function") {
              current.arguments.forEach((argument, index) => {
                if (argument.type === "SpreadElement") return;
                propagated = assignParameterInfo(
                  target,
                  index,
                  valueInfo(argument, environment, scope)
                ) || propagated;
              });
            }
          }
          for (const child of astChildren(current)) inspect(child);
        };
        for (const statement of moduleRecord.ast.body) inspect(statement);
      }
      if (!propagated) break;
    }

    let changed = true;
    while (changed) {
      changed = false;
      for (const {binding, node, parentScope} of this.functionJobs) {
        if (binding.returnStaticType) continue;
        const localArrays = new Set();
        (node.params ?? []).forEach((param, index) => {
          const target = param.type === "AssignmentPattern" ? param.left : param;
          if (target.type === "Identifier" && binding.parameterStaticTypes[index] === "array") {
            localArrays.add(target.name);
          }
        });
        const returns = [];
        const inspect = current => {
          if (!current?.type) return;
          if (current !== node && isFunctionNode(current)) return;
          if (current.type === "VariableDeclarator" && current.id?.type === "Identifier") {
            if (current.init?.type === "ArrayExpression") {
              localArrays.add(current.id.name);
            } else if (current.init?.type === "CallExpression" && current.init.callee.type === "Identifier") {
              const target = parentScope.lookup(current.init.callee.name);
              if (target?.returnStaticType === "array") localArrays.add(current.id.name);
            }
          }
          if (current.type === "ReturnStatement") returns.push(current.argument);
          for (const child of astChildren(current)) inspect(child);
        };
        inspect(node.body);
        if (
          returns.length > 0 &&
          returns.every(value => (
            value?.type === "ArrayExpression" ||
            (value?.type === "Identifier" && localArrays.has(value.name)) ||
            (
              value?.type === "CallExpression" &&
              value.callee.type === "Identifier" &&
              parentScope.lookup(value.callee.name)?.returnStaticType === "array"
            )
          ))
        ) {
          binding.returnStaticType = "array";
          changed = true;
        }
      }
    }

    for (const moduleRecord of this.graph.modules) {
      const scope = this.moduleScopes.get(moduleRecord);
      for (const original of moduleRecord.ast.body) {
        const statement = original.declaration ?? original;
        if (statement.type !== "VariableDeclaration") continue;
        for (const declaration of statement.declarations) {
          if (
            declaration.id?.type !== "Identifier" ||
            declaration.init?.type !== "CallExpression" ||
            declaration.init.callee.type !== "Identifier"
          ) continue;
          const variable = this.nodeBindings.get(declaration);
          const target = scope.lookup(declaration.init.callee.name);
          if (variable?.type !== "variable" || target?.type !== "function") continue;
          variable.staticType = target.returnStaticType ?? variable.staticType;
          variable.staticObjectShape =
            target.returnStaticObjectShape ??
            variable.staticObjectShape;
        }
      }
    }
  }

  analyzeStaticObject(declaration, program, parents) {
    const properties = [];
    const propertySet = new Set();
    for (const property of declaration.init.properties) {
      const name = objectPropertyName(property);
      if (name === null) return null;
      if (!propertySet.has(name)) {
        propertySet.add(name);
        properties.push(name);
      }
    }

    let root = program;
    let ancestor = declaration;
    while (parents.has(ancestor)) {
      ancestor = parents.get(ancestor);
      if (
        ancestor.type === "ExportNamedDeclaration" ||
        ancestor.type === "ExportDefaultDeclaration"
      ) return null;
      if (isFunctionNode(ancestor)) {
        root = ancestor;
        break;
      }
    }

    const variableName = declaration.id.name;
    let isStatic = true;
    const inspect = node => {
      if (!isStatic || !node?.type) return;
      if (
        node.type === "Identifier" &&
        node.name === variableName &&
        node !== declaration.id
      ) {
        const parent = parents.get(node);
        if (isNonReferenceIdentifier(node, parent)) {
          // Property names and labels are not variable references.
        } else if (parent?.type === "MemberExpression" && parent.object === node) {
          const name = propertyName(parent);
          const memberParent = parents.get(parent);
          if (
            name === null ||
            (memberParent?.type === "CallExpression" && memberParent.callee === parent)
          ) {
            isStatic = false;
            return;
          }
          if (!propertySet.has(name)) {
            propertySet.add(name);
            properties.push(name);
          }
        } else {
          isStatic = false;
          return;
        }
      }
      for (const child of astChildren(node)) inspect(child);
    };
    inspect(root);
    if (!isStatic) return null;

    return this.createStaticShape(properties);
  }

  discoverStaticClasses() {
    const classProperties = new Map(
      [...this.classes.values()].map(info => [info, []])
    );
    const classPropertySets = new Map(
      [...this.classes.values()].map(info => [info, new Set()])
    );
    const safeClasses = new Map(
      [...this.classes.values()].map(info => [info, true])
    );
    const instanceCandidates = [];

    const addProperty = (info, name) => {
      const names = classProperties.get(info);
      const namesSet = classPropertySets.get(info);
      if (!namesSet.has(name)) {
        namesSet.add(name);
        names.push(name);
      }
    };

    for (const info of this.classes.values()) {
      for (const field of info.fields) {
        const name = objectPropertyName({
          ...field,
          type: "Property",
          kind: "init",
          method: false
        });
        if (name === null) {
          safeClasses.set(info, false);
        } else {
          addProperty(info, name);
        }
      }
      const parents = new WeakMap();
      const inspectClass = (node, parent = null) => {
        if (!node?.type || !safeClasses.get(info)) return;
        if (parent) parents.set(node, parent);
        if (node.type === "ThisExpression") {
          if (parent?.type !== "MemberExpression" || parent.object !== node) {
            safeClasses.set(info, false);
            return;
          }
          const name = propertyName(parent);
          if (name === null) {
            safeClasses.set(info, false);
            return;
          }
          const memberParent = parents.get(parent);
          if (memberParent?.type === "CallExpression" && memberParent.callee === parent) {
            safeClasses.set(info, false);
            return;
          }
          addProperty(info, name);
        }
        for (const child of astChildren(node)) inspectClass(child, node);
      };
      inspectClass(info.node);
    }

    for (const moduleRecord of this.graph.modules) {
      const parents = new WeakMap();
      const visit = (node, parent = null) => {
        if (!node?.type) return;
        if (parent) parents.set(node, parent);
        if (node.type === "NewExpression" && node.callee?.type === "Identifier") {
          const binding = this.moduleScopes.get(moduleRecord).lookup(node.callee.name);
          if (binding?.type === "class") {
            const info = binding.classInfo;
            const declaration = parent?.type === "VariableDeclarator" && parent.init === node
              ? parent
              : null;
            if (!declaration || declaration.id?.type !== "Identifier") {
              safeClasses.set(info, false);
            } else {
              instanceCandidates.push({info, node, declaration, program: moduleRecord.ast, parents});
            }
          }
        }
        for (const child of astChildren(node)) visit(child, node);
      };
      visit(moduleRecord.ast);
    }

    for (const candidate of instanceCandidates) {
      if (!safeClasses.get(candidate.info)) continue;
      const properties = this.analyzeStaticClassInstance(candidate);
      if (!properties) {
        safeClasses.set(candidate.info, false);
        continue;
      }
      for (const name of properties) addProperty(candidate.info, name);
    }

    let changed = true;
    while (changed) {
      changed = false;
      for (const info of this.classes.values()) {
        if (!info.parent) continue;
        if (safeClasses.get(info) !== safeClasses.get(info.parent)) {
          if (safeClasses.get(info)) {
            safeClasses.set(info, false);
            changed = true;
          }
          if (safeClasses.get(info.parent)) {
            safeClasses.set(info.parent, false);
            changed = true;
          }
        }
      }
    }

    const ordered = [...this.classes.values()]
      .sort((left, right) => this.classDepth(left) - this.classDepth(right));
    for (const info of ordered) {
      if (!safeClasses.get(info)) continue;
      const properties = [...(info.parent?.staticObjectShape?.properties ?? [])];
      const propertySet = new Set(properties);
      for (const name of classProperties.get(info)) {
        if (!propertySet.has(name)) {
          propertySet.add(name);
          properties.push(name);
        }
      }
      const shape = {
        id: this.staticShapes.length + 1,
        properties,
        slots: new Map(properties.map((name, index) => [name, index + 1])),
        classInfo: info
      };
      info.staticObjectShape = shape;
      this.staticShapes.push(shape);
    }

    for (const candidate of instanceCandidates) {
      if (!candidate.info.staticObjectShape) continue;
      this.staticClassInstances.set(candidate.node, candidate.info);
      const binding = this.nodeBindings.get(candidate.declaration);
      if (binding?.type === "variable") {
        binding.staticObjectShape = candidate.info.staticObjectShape;
        binding.staticClassInfo = candidate.info;
      }
    }
  }

  analyzeStaticClassInstance({info, declaration, program, parents}) {
    const properties = [];
    const propertySet = new Set();
    let root = program;
    let ancestor = declaration;
    while (parents.has(ancestor)) {
      ancestor = parents.get(ancestor);
      if (
        ancestor.type === "ExportNamedDeclaration" ||
        ancestor.type === "ExportDefaultDeclaration"
      ) return null;
      if (isFunctionNode(ancestor)) {
        root = ancestor;
        break;
      }
    }

    const variableName = declaration.id.name;
    let isStatic = true;
    const inspect = node => {
      if (!isStatic || !node?.type) return;
      if (
        node.type === "Identifier" &&
        node.name === variableName &&
        node !== declaration.id
      ) {
        const parent = parents.get(node);
        if (isNonReferenceIdentifier(node, parent)) {
          // Property names and labels are not variable references.
        } else if (parent?.type === "MemberExpression" && parent.object === node) {
          const name = propertyName(parent);
          if (name === null) {
            isStatic = false;
            return;
          }
          const memberParent = parents.get(parent);
          const isMethodCall =
            memberParent?.type === "CallExpression" &&
            memberParent.callee === parent;
          if (isMethodCall) {
            if (!this.lookupInstanceMethod(info, name)) {
              isStatic = false;
              return;
            }
          } else if (!propertySet.has(name)) {
            propertySet.add(name);
            properties.push(name);
          }
        } else if (
          parent?.type === "BinaryExpression" &&
          parent.operator === "instanceof" &&
          parent.left === node
        ) {
          // The concrete class is known at compile time.
        } else {
          isStatic = false;
          return;
        }
      }
      for (const child of astChildren(node)) inspect(child);
    };
    inspect(root);
    return isStatic ? properties : null;
  }

  lookupInstanceMethod(info, name) {
    let current = info;
    while (current) {
      const method = current.methods.get(name);
      if (method) return method;
      current = current.parent;
    }
    return null;
  }

  isClassOrSubclass(info, expected) {
    let current = info;
    while (current) {
      if (current === expected) return true;
      current = current.parent;
    }
    return false;
  }

  makeContext(scope, extra = {}) {
    return {
      scope,
      module: extra.module ?? scope.module,
      functionBinding: extra.functionBinding ?? null,
      currentClass: extra.currentClass ?? null,
      currentMethod: extra.currentMethod ?? null,
      loopControl: extra.loopControl ?? null,
      switchControl: extra.switchControl ?? null,
      withObject: extra.withObject ?? null
    };
  }

  contextWith(context, changes) {
    return {...context, ...changes};
  }

  truthy(lowered) {
    switch (lowered?.staticType) {
      case "string":
        return this.runtime.gt(
          this.ir.expression("operator_length", {STRING: lowered.value}),
          literal(0)
        );
      case "number":
        return this.runtime.not(this.runtime.eq(lowered.value, literal(0)));
      case "boolean":
        return lowered.value;
      case "null":
      case "undefined":
        return booleanLiteral(false);
      case "array":
      case "object":
      case "function":
        return booleanLiteral(true);
      default:
        return lowered?.value ?? booleanLiteral(false);
    }
  }

  nullish(lowered) {
    if (lowered?.staticType === "null" || lowered?.staticType === "undefined") {
      return booleanLiteral(true);
    }
    if (lowered?.staticType) return booleanLiteral(false);
    return this.runtime.eq(lowered?.value ?? literal(""), literal(""));
  }

  compileFunctionJobs() {
    for (const job of this.functionJobs) this.compileFunctionJob(job);
  }

  compileFunctionJob({binding, node, parentScope, module}) {
    const scope = parentScope.child(binding.procedure.name, "function");
    const context = this.makeContext(scope, {module, functionBinding: binding});
    const body = [this.ir.setVariable(binding.returnVariable, literal(""))];
    binding.procedure.params.forEach((param, index) => {
      const local = this.defineVariable(
        scope,
        param.name,
        "param",
        `param:${binding.procedure.id}:${param.name}`
      );
      local.staticType = binding.parameterStaticTypes?.[index] ?? null;
      local.staticObjectShape = binding.parameterStaticObjectShapes?.[index] ?? null;
      local.staticArrayElementType =
        binding.parameterStaticArrayElementTypes?.[index] ??
        null;
      body.push(this.ir.setVariable(local.variable, this.ir.argumentExpression(binding.procedure.params[index])));
    });
    const statements = node.body.type === "BlockStatement"
      ? node.body.body
      : [{type: "ReturnStatement", argument: node.body, loc: node.body.loc}];
    this.predeclareBlock(statements, scope, context);
    body.push(...this.compileStatements(statements, context));
    binding.procedure.body = body;
  }

  compileClassJobs() {
    for (const job of this.classJobs.filter(Boolean)) this.compileClassJob(job);
  }

  compileClassJob({info, method, module}) {
    const scope = info.scope.child(method.procedure.name, "function");
    const functionBinding = {
      type: "function",
      name: method.name,
      procedure: method.procedure,
      returnVariable: method.returnVariable,
      async: method.async
    };
    const context = this.makeContext(scope, {
      module,
      functionBinding,
      currentClass: info,
      currentMethod: method
    });
    const body = [this.ir.setVariable(method.returnVariable, literal(""))];
    method.procedure.params.forEach((param, index) => {
      const local = this.defineVariable(
        scope,
        param.name,
        "param",
        `param:${method.procedure.id}:${param.name}`
      );
      body.push(this.ir.setVariable(local.variable, this.ir.argumentExpression(method.procedure.params[index])));
    });
    const thisBinding = scope.lookup("this");
    if (thisBinding && !method.static && info.staticObjectShape) {
      thisBinding.staticObjectShape = info.staticObjectShape;
      thisBinding.staticClassInfo = info;
    }
    if (method.constructor && thisBinding) {
      if (method.generated && info.parent) {
        const parentConstructor = info.parent.methods.get("constructor");
        body.push(this.ir.call(parentConstructor.procedure, [
          this.ir.variableExpression(thisBinding.variable),
          ...method.procedure.params.slice(1).map(param => {
            const binding = scope.lookup(param.name);
            return this.ir.variableExpression(binding.variable);
          })
        ]));
      }
      for (const field of info.fields) {
        const key = field.key.type === "Identifier" ? field.key.name : String(field.key.value);
        const lowered = field.value
          ? this.compileExpression(field.value, context)
          : {prelude: [], value: literal("")};
        body.push(...lowered.prelude);
        if (info.staticObjectShape) {
          body.push(this.runtime.staticObjectSet(
            this.ir.variableExpression(thisBinding.variable),
            info.staticObjectShape.slots.get(key),
            lowered.value
          ));
        } else {
          body.push(this.ir.call(this.runtime.ensureObjectSet().procedure, [
            this.ir.variableExpression(thisBinding.variable),
            literal(key),
            lowered.value
          ]));
        }
      }
    }
    if (method.node) {
      this.predeclareBlock(method.node.body.body, scope, context);
      body.push(...this.compileStatements(method.node.body.body, context));
    }
    method.procedure.body = body;
  }

  emitClassTableInitialization() {
    this.runtime.ensureHeap();
    const body = [];
    for (const info of this.classes.values()) {
      body.push(
        this.runtime.listAdd(this.runtime.classNames, literal(info.name)),
        this.runtime.listAdd(this.runtime.classParents, literal(info.parent?.name ?? ""))
      );
    }
    return body;
  }

  compileModuleBody(moduleRecord, context) {
    const result = [];
    for (const node of moduleRecord.ast.body) {
      if (node.type === "ImportDeclaration" || node.type === "ExportAllDeclaration") continue;
      if (node.type === "ExportNamedDeclaration") {
        if (node.declaration) result.push(...this.compileStatement(node.declaration, context));
        continue;
      }
      if (node.type === "ExportDefaultDeclaration") {
        if (
          node.declaration.type === "FunctionDeclaration" ||
          node.declaration.type === "ClassDeclaration" ||
          isFunctionNode(node.declaration) ||
          node.declaration.type === "ClassExpression"
        ) continue;
        const binding = this.nodeBindings.get(node);
        const lowered = this.compileExpression(node.declaration, context);
        result.push(...lowered.prelude, this.ir.setVariable(binding.variable, lowered.value));
        continue;
      }
      result.push(...this.compileStatement(node, context));
    }
    return result;
  }

  predeclareBlock(statements, scope, context) {
    for (const node of statements ?? []) {
      if (node.type === "VariableDeclaration") {
        let declarationScope = scope;
        if (node.kind === "var") {
          while (
            declarationScope.parent &&
            declarationScope.kind !== "function" &&
            declarationScope.kind !== "module"
          ) {
            declarationScope = declarationScope.parent;
          }
        }
        for (const declaration of node.declarations) {
          if (declaration.id.type !== "Identifier") continue;
          const existing = declarationScope.lookupOwn(declaration.id.name);
          if (existing) {
            existing.staticType =
              context.functionBinding?.localStaticTypes?.get(declaration.id.name) ??
              existing.staticType;
            existing.staticArrayElementType =
              context.functionBinding?.localStaticArrayElementTypes?.get(
                declaration.id.name
              ) ??
              existing.staticArrayElementType;
            existing.staticObjectShape =
              this.staticObjectShapes.get(declaration.init) ??
              context.functionBinding?.localStaticObjectShapes?.get(declaration.id.name) ??
              existing.staticObjectShape;
            const classInfo = this.staticClassInstances.get(declaration.init);
            if (classInfo) {
              existing.staticObjectShape = classInfo.staticObjectShape;
              existing.staticClassInfo = classInfo;
            }
            this.nodeBindings.set(declaration, existing);
            continue;
          }
          const binding = this.defineVariable(
            declarationScope,
            declaration.id.name,
            node.kind,
            `${context.module.id}:${declarationScope.name}:${declaration.id.name}:${this.scopeCounter++}`
          );
          binding.staticType =
            context.functionBinding?.localStaticTypes?.get(declaration.id.name) ??
            null;
          binding.staticArrayElementType =
            context.functionBinding?.localStaticArrayElementTypes?.get(
              declaration.id.name
            ) ??
            null;
          binding.staticObjectShape =
            this.staticObjectShapes.get(declaration.init) ??
            context.functionBinding?.localStaticObjectShapes?.get(declaration.id.name) ??
            null;
          const classInfo = this.staticClassInstances.get(declaration.init);
          if (classInfo) {
            binding.staticObjectShape = classInfo.staticObjectShape;
            binding.staticClassInfo = classInfo;
          }
          this.nodeBindings.set(declaration, binding);
        }
      }
    }
  }

  compileStatements(statements, context) {
    return (statements ?? []).flatMap(statement => this.compileStatement(statement, context));
  }

  compileStatement(node, context) {
    if (!node) return [];
    switch (node.type) {
      case "EmptyStatement":
      case "DebuggerStatement":
      case "ImportDeclaration":
      case "ExportAllDeclaration":
        return [];
      case "ExpressionStatement": {
        const lowered = this.compileExpression(node.expression, context);
        return lowered.prelude;
      }
      case "VariableDeclaration": {
        const body = [];
        for (const declaration of node.declarations) {
          if (declaration.id.type !== "Identifier") continue;
          const binding = this.nodeBindings.get(declaration) ??
            context.scope.lookup(declaration.id.name) ??
            this.defineVariable(
              context.scope,
              declaration.id.name,
              node.kind,
              `${context.module.id}:${context.scope.name}:${declaration.id.name}:${this.scopeCounter++}`
            );
          if (binding.type !== "variable" || !declaration.init || isFunctionNode(declaration.init)) continue;
          const lowered = this.compileExpression(declaration.init, context);
          binding.staticType =
            lowered.staticType ??
            staticExpressionType(declaration.init) ??
            binding.staticType;
          binding.staticArrayElementType =
            lowered.staticArrayElementType ??
            binding.staticArrayElementType;
          binding.staticObjectShape =
            lowered.staticObjectShape ??
            binding.staticObjectShape;
          binding.staticClassInfo =
            lowered.staticClassInfo ??
            binding.staticClassInfo;
          body.push(...lowered.prelude, this.ir.setVariable(binding.variable, lowered.value));
        }
        return body;
      }
      case "BlockStatement": {
        const scope = context.scope.child(`block${++this.scopeCounter}`, "block");
        const childContext = this.contextWith(context, {scope});
        this.predeclareBlock(node.body, scope, childContext);
        return this.compileStatements(node.body, childContext);
      }
      case "IfStatement": {
        const test = this.compileExpression(node.test, context);
        const consequent = this.compileStatement(node.consequent, context);
        const alternate = node.alternate ? this.compileStatement(node.alternate, context) : null;
        return [
          ...test.prelude,
          alternate
            ? this.ir.statement("control_if_else", {
              CONDITION: this.truthy(test),
              SUBSTACK: consequent,
              SUBSTACK2: alternate
            })
            : this.ir.statement("control_if", {
              CONDITION: this.truthy(test),
              SUBSTACK: consequent
            })
        ];
      }
      case "WhileStatement":
        return this.compileWhile(node, context);
      case "ForStatement":
        return this.compileFor(node, context);
      case "ForInStatement":
        return this.compileForIn(node, context);
      case "ForOfStatement":
        return this.compileForOf(node, context);
      case "DoWhileStatement":
        return this.compileDoWhile(node, context);
      case "BreakStatement":
        if (context.loopControl) {
          return [
            ...(context.loopControl.breakVariable
              ? [this.ir.setVariable(context.loopControl.breakVariable, literal(1))]
              : []),
            this.ir.statement("control_stop", {}, {STOP_OPTION: "this script"})
          ];
        }
        if (context.switchControl) {
          return [this.ir.statement("control_stop", {}, {STOP_OPTION: "this script"})];
        }
        this.diagnostics.error("break の対象ループまたは switch がありません", node, context.module.path);
        return [];
      case "ContinueStatement":
        if (!context.loopControl) {
          this.diagnostics.error("continue の対象ループがありません", node, context.module.path);
          return [];
        }
        return [this.ir.statement("control_stop", {}, {STOP_OPTION: "this script"})];
      case "ReturnStatement": {
        if (!context.functionBinding) {
          this.diagnostics.error("return は関数内でのみ使用できます", node, context.module.path);
          return [];
        }
        const value = node.argument
          ? this.compileExpression(node.argument, context)
          : {prelude: [], value: literal("")};
        return [
          ...value.prelude,
          this.ir.setVariable(context.functionBinding.returnVariable, value.value),
          this.ir.statement("control_stop", {}, {STOP_OPTION: "this script"})
        ];
      }
      case "SwitchStatement":
        return this.compileSwitch(node, context);
      case "ThrowStatement": {
        const errorState = this.runtime.ensureErrorState();
        const value = this.compileExpression(node.argument, context);
        return [
          ...value.prelude,
          this.ir.setVariable(errorState.error, literal("Error")),
          this.ir.setVariable(errorState.value, value.value),
          this.ir.statement("control_stop", {}, {STOP_OPTION: "this script"})
        ];
      }
      case "TryStatement":
        return this.compileTry(node, context);
      case "WithStatement":
        return this.compileWith(node, context);
      case "LabeledStatement":
        return this.compileStatement(node.body, context);
      case "FunctionDeclaration":
      case "ClassDeclaration":
        if (!this.nodeBindings.has(node)) {
          this.diagnostics.error(
            `${node.type === "FunctionDeclaration" ? "ネストした function" : "ネストした class"} は未対応です`,
            node,
            context.module.path
          );
        }
        return [];
      default:
        this.diagnostics.error(`未対応の文: ${node.type}`, node, context.module.path);
        return [];
    }
  }

  loopBody(node, context, label) {
    const hasBreak = containsNodeType(node, new Set(["BreakStatement"]), {skipLoops: true});
    const hasContinue = containsNodeType(node, new Set(["ContinueStatement"]), {skipLoops: true});
    if (!hasBreak && !hasContinue) {
      return {
        before: [],
        iteration: this.compileStatement(node, context),
        breakVariable: null
      };
    }
    const loopId = ++this.loopCounter;
    const breakVariable = hasBreak
      ? this.ir.variable(
        `control:loop:${loopId}:break`,
        `__js_${sanitizeName(label)}_${loopId}_break`,
        {kind: "control", internal: true, initial: 0}
      )
      : null;
    const procedure = this.ir.procedure(
      `control:loop:${loopId}:body`,
      `__js_${sanitizeName(label)}_${loopId}_body`,
      [],
      {
        generated: true,
        warp: context.functionBinding?.procedure?.warp !== false
      }
    );
    const wrapperScope = context.scope.child(`${label}${loopId}`, "function");
    const wrapperContext = this.contextWith(context, {
      scope: wrapperScope,
      loopControl: {breakVariable, procedure}
    });
    if (node.type === "BlockStatement") {
      this.predeclareBlock(node.body, wrapperScope, wrapperContext);
      procedure.body = this.compileStatements(node.body, wrapperContext);
    } else {
      procedure.body = this.compileStatement(node, wrapperContext);
    }
    return {
      before: breakVariable ? [this.ir.setVariable(breakVariable, literal(0))] : [],
      iteration: [this.ir.call(procedure)],
      breakVariable
    };
  }

  loopCondition(node, context) {
    if (!node) return {before: [], condition: booleanLiteral(true), refresh: []};
    const lowered = this.compileExpression(node, context);
    const condition = this.truthy(lowered);
    if (!lowered.prelude.length) {
      return {before: [], condition, refresh: []};
    }
    const temp = this.makeTemp(context, "loop_condition");
    return {
      before: [...lowered.prelude, this.ir.setVariable(temp, condition)],
      condition: this.ir.variableExpression(temp),
      refresh: [...lowered.prelude, this.ir.setVariable(temp, condition)]
    };
  }

  breakCondition(condition, breakVariable) {
    const finished = this.runtime.not(condition);
    return breakVariable
      ? this.runtime.or(
        finished,
        this.runtime.eq(this.ir.variableExpression(breakVariable), literal(1))
      )
      : finished;
  }

  compileWhile(node, context) {
    const loop = this.loopBody(node.body, context, "while");
    const condition = this.loopCondition(node.test, context);
    const iteration = [...loop.iteration, ...condition.refresh];
    return [
      ...loop.before,
      ...condition.before,
      this.ir.statement("control_repeat_until", {
        CONDITION: this.breakCondition(condition.condition, loop.breakVariable),
        SUBSTACK: iteration
      })
    ];
  }

  compileDoWhile(node, context) {
    const loop = this.loopBody(node.body, context, "do_while");
    const test = this.compileExpression(node.test, context);
    const condition = this.makeTemp(context, "do_while_condition");
    const refresh = [
      ...test.prelude,
      this.ir.setVariable(condition, this.truthy(test))
    ];
    const guardedRefresh = loop.breakVariable
      ? [this.ir.statement("control_if", {
        CONDITION: this.runtime.not(
          this.runtime.eq(
            this.ir.variableExpression(loop.breakVariable),
            literal(1)
          )
        ),
        SUBSTACK: refresh
      })]
      : refresh;
    return [
      ...loop.before,
      this.ir.setVariable(condition, booleanLiteral(true)),
      this.ir.statement("control_repeat_until", {
        CONDITION: this.breakCondition(
          this.ir.variableExpression(condition),
          loop.breakVariable
        ),
        SUBSTACK: [...loop.iteration, ...guardedRefresh]
      })
    ];
  }

  canonicalForCount(node, context) {
    if (
      node.init?.type !== "VariableDeclaration" ||
      node.init.declarations.length !== 1 ||
      node.init.declarations[0].id.type !== "Identifier" ||
      node.init.declarations[0].init?.type !== "Literal" ||
      Number(node.init.declarations[0].init.value) !== 0 ||
      node.test?.type !== "BinaryExpression" ||
      !["<", "<="].includes(node.test.operator) ||
      node.test.left.type !== "Identifier" ||
      node.test.left.name !== node.init.declarations[0].id.name ||
      !(
        node.update?.type === "UpdateExpression" &&
        node.update.argument.type === "Identifier" &&
        node.update.argument.name === node.init.declarations[0].id.name &&
        node.update.operator === "++"
      )
    ) return null;
    const end = this.compileExpression(node.test.right, context);
    return {
      prelude: end.prelude,
      value: node.test.operator === "<="
        ? this.runtime.add(end.value, literal(1))
        : end.value
    };
  }

  compileFor(node, context) {
    const scope = context.scope.child(`for${++this.scopeCounter}`, "block");
    const childContext = this.contextWith(context, {scope});
    if (node.init?.type === "VariableDeclaration") this.predeclareBlock([node.init], scope, childContext);
    const initial = node.init
      ? node.init.type === "VariableDeclaration"
        ? this.compileStatement(node.init, childContext)
        : this.compileExpression(node.init, childContext).prelude
      : [];
    const loop = this.loopBody(node.body, childContext, "for");
    const update = node.update ? this.compileExpression(node.update, childContext).prelude : [];
    const guardedUpdate = loop.breakVariable
      ? [this.ir.statement("control_if", {
        CONDITION: this.runtime.not(
          this.runtime.eq(this.ir.variableExpression(loop.breakVariable), literal(1))
        ),
        SUBSTACK: update
      })]
      : update;
    const canonical = this.canonicalForCount(node, childContext);
    if (canonical) {
      const iterationBody = [...loop.iteration, ...guardedUpdate];
      const body = loop.breakVariable
        ? [this.ir.statement("control_if", {
          CONDITION: this.runtime.not(
            this.runtime.eq(this.ir.variableExpression(loop.breakVariable), literal(1))
          ),
          SUBSTACK: iterationBody
        })]
        : iterationBody;
      return [
        ...initial,
        ...loop.before,
        ...canonical.prelude,
        this.ir.statement("control_repeat", {
          TIMES: canonical.value,
          SUBSTACK: body
        })
      ];
    }
    const condition = this.loopCondition(node.test, childContext);
    return [
      ...initial,
      ...loop.before,
      ...condition.before,
      this.ir.statement("control_repeat_until", {
        CONDITION: this.breakCondition(condition.condition, loop.breakVariable),
        SUBSTACK: [...loop.iteration, ...guardedUpdate, ...condition.refresh]
      })
    ];
  }

  forTargetBinding(left, context) {
    if (left.type === "VariableDeclaration") {
      this.predeclareBlock([left], context.scope, context);
      const declaration = left.declarations[0];
      return this.nodeBindings.get(declaration) ?? context.scope.lookup(declaration.id.name);
    }
    if (left.type === "Identifier") return context.scope.lookup(left.name);
    return null;
  }

  compileForIn(node, context) {
    const scope = context.scope.child(`forin${++this.scopeCounter}`, "block");
    const childContext = this.contextWith(context, {scope});
    const binding = this.forTargetBinding(node.left, childContext);
    if (!binding || binding.type !== "variable") {
      this.diagnostics.error("for...in の左辺は変数だけ対応しています", node.left, context.module.path);
      return [];
    }
    const object = this.compileExpression(node.right, childContext);
    const objectTemp = this.makeTemp(childContext, "for_in_object");
    const index = this.makeTemp(childContext, "for_in_index");
    this.runtime.ensureHeap();
    const loop = this.loopBody(node.body, childContext, "for_in");
    const belongs = this.runtime.eq(
      this.runtime.listItem(this.runtime.heapObjects, this.ir.variableExpression(index)),
      this.ir.variableExpression(objectTemp)
    );
    const key = this.runtime.listItem(this.runtime.heapKeys, this.ir.variableExpression(index));
    return [
      ...object.prelude,
      this.ir.setVariable(objectTemp, object.value),
      this.ir.setVariable(index, literal(1)),
      ...loop.before,
      this.ir.statement("control_repeat_until", {
        CONDITION: this.runtime.or(
          this.runtime.gt(
            this.ir.variableExpression(index),
            this.runtime.listLength(this.runtime.heapObjects)
          ),
          loop.breakVariable
            ? this.runtime.eq(this.ir.variableExpression(loop.breakVariable), literal(1))
            : booleanLiteral(false)
        ),
        SUBSTACK: [
          this.ir.statement("control_if", {
            CONDITION: belongs,
            SUBSTACK: [
              this.ir.setVariable(binding.variable, key),
              ...loop.iteration
            ]
          }),
          this.ir.changeVariable(index, literal(1))
        ]
      })
    ];
  }

  compileForOf(node, context) {
    const scope = context.scope.child(`forof${++this.scopeCounter}`, "block");
    const childContext = this.contextWith(context, {scope});
    const binding = this.forTargetBinding(node.left, childContext);
    if (!binding || binding.type !== "variable") {
      this.diagnostics.error("for...of の左辺は変数だけ対応しています", node.left, context.module.path);
      return [];
    }
    const object = this.compileExpression(node.right, childContext);
    const objectTemp = this.makeTemp(childContext, "for_of_object");
    const index = this.makeTemp(childContext, "for_of_index");
    const length = this.makeTemp(childContext, "for_of_length");
    const getHelper = this.runtime.ensureObjectGet();
    const loop = this.loopBody(node.body, childContext, "for_of");
    return [
      ...object.prelude,
      this.ir.setVariable(objectTemp, object.value),
      this.ir.setVariable(index, literal(0)),
      ...loop.before,
      this.ir.call(getHelper.procedure, [this.ir.variableExpression(objectTemp), literal("length")]),
      this.ir.setVariable(length, this.ir.variableExpression(getHelper.returnVariable)),
      this.ir.statement("control_repeat_until", {
        CONDITION: this.runtime.or(
          this.runtime.gt(
            this.ir.variableExpression(index),
            this.runtime.sub(this.ir.variableExpression(length), literal(1))
          ),
          loop.breakVariable
            ? this.runtime.eq(this.ir.variableExpression(loop.breakVariable), literal(1))
            : booleanLiteral(false)
        ),
        SUBSTACK: [
          this.ir.call(getHelper.procedure, [
            this.ir.variableExpression(objectTemp),
            this.ir.variableExpression(index)
          ]),
          this.ir.setVariable(binding.variable, this.ir.variableExpression(getHelper.returnVariable)),
          ...loop.iteration,
          this.ir.changeVariable(index, literal(1))
        ]
      })
    ];
  }

  compileSwitch(node, context) {
    const discriminant = this.compileExpression(node.discriminant, context);
    const value = this.makeTemp(context, "switch_value");
    const switchId = ++this.loopCounter;
    const start = this.ir.variable(
      `control:switch:${switchId}:start`,
      `__js_switch_${switchId}_start`,
      {kind: "control", internal: true, initial: 0}
    );
    const procedure = this.ir.procedure(
      `control:switch:${switchId}:body`,
      `__js_switch_${switchId}_body`,
      [],
      {
        generated: true,
        warp: context.functionBinding?.procedure?.warp !== false
      }
    );
    const scope = context.scope.child(`switch${switchId}`, "function");
    const switchContext = this.contextWith(context, {
      scope,
      loopControl: null,
      switchControl: {procedure}
    });
    this.predeclareBlock(
      node.cases.flatMap(switchCase => switchCase.consequent),
      scope,
      switchContext
    );

    const body = [this.ir.setVariable(start, literal(0))];
    let defaultIndex = node.cases.length;
    node.cases.forEach((switchCase, index) => {
      if (switchCase.test === null) {
        defaultIndex = index;
        return;
      }
      const test = this.compileExpression(switchCase.test, switchContext);
      const matches = this.strictEquals({
        left: this.ir.variableExpression(value),
        right: test.value,
        leftType: discriminant.staticType,
        rightType: test.staticType ?? staticExpressionType(switchCase.test)
      });
      body.push(this.ir.statement("control_if", {
        CONDITION: this.runtime.eq(this.ir.variableExpression(start), literal(0)),
        SUBSTACK: [
          ...test.prelude,
          this.ir.statement("control_if", {
            CONDITION: matches,
            SUBSTACK: [this.ir.setVariable(start, literal(index + 1))]
          })
        ]
      }));
    });
    body.push(this.ir.statement("control_if", {
      CONDITION: this.runtime.eq(this.ir.variableExpression(start), literal(0)),
      SUBSTACK: [this.ir.setVariable(
        start,
        defaultIndex < node.cases.length
          ? literal(defaultIndex + 1)
          : literal(node.cases.length + 1)
      )]
    }));
    node.cases.forEach((switchCase, index) => {
      const consequent = this.compileStatements(
        switchCase.consequent,
        switchContext
      );
      if (!consequent.length) return;
      body.push(this.ir.statement("control_if", {
        CONDITION: this.runtime.not(
          this.runtime.gt(
            this.ir.variableExpression(start),
            literal(index + 1)
          )
        ),
        SUBSTACK: consequent
      }));
    });
    procedure.body = body;
    return [
      ...discriminant.prelude,
      this.ir.setVariable(value, discriminant.value),
      this.ir.call(procedure)
    ];
  }

  compileTry(node, context) {
    const errorState = this.runtime.ensureErrorState();
    const tryId = ++this.tryCounter;
    const procedure = this.ir.procedure(
      `control:try:${tryId}`,
      `__js_try_${tryId}`,
      [],
      {
        generated: true,
        warp: context.functionBinding?.procedure?.warp !== false
      }
    );
    const tryScope = context.scope.child(`try${tryId}`, "function");
    const tryContext = this.contextWith(context, {scope: tryScope});
    this.predeclareBlock(node.block.body, tryScope, tryContext);
    procedure.body = this.compileStatements(node.block.body, tryContext);
    const body = [
      this.ir.setVariable(errorState.error, literal("")),
      this.ir.setVariable(errorState.value, literal("")),
      this.ir.call(procedure)
    ];
    if (node.handler) {
      const catchScope = context.scope.child(`catch${tryId}`, "block");
      const catchContext = this.contextWith(context, {scope: catchScope});
      let catchBinding = null;
      if (node.handler.param?.type === "Identifier") {
        catchBinding = this.defineVariable(
          catchScope,
          node.handler.param.name,
          "let",
          `control:try:${tryId}:catch:${node.handler.param.name}`
        );
      }
      this.predeclareBlock(node.handler.body.body, catchScope, catchContext);
      const catchBody = [
        ...(catchBinding
          ? [this.ir.setVariable(catchBinding.variable, this.ir.variableExpression(errorState.value))]
          : []),
        this.ir.setVariable(errorState.error, literal("")),
        ...this.compileStatements(node.handler.body.body, catchContext)
      ];
      body.push(this.ir.statement("control_if", {
        CONDITION: this.runtime.not(
          this.runtime.eq(this.ir.variableExpression(errorState.error), literal(""))
        ),
        SUBSTACK: catchBody
      }));
    }
    if (node.finalizer) {
      body.push(...this.compileStatement(node.finalizer, context));
    }
    return body;
  }

  compileWith(node, context) {
    const object = this.compileExpression(node.object, context);
    const temp = this.makeTemp(context, "with_object");
    const withContext = this.contextWith(context, {
      withObject: this.ir.variableExpression(temp)
    });
    return [
      ...object.prelude,
      this.ir.setVariable(temp, object.value),
      ...this.compileStatement(node.body, withContext)
    ];
  }

  makeTemp(context, hint = "temp") {
    const id = ++this.tempCounter;
    return this.ir.variable(
      `temp:${context.module.id}:${id}:${hint}`,
      `__js_${sanitizeName(hint)}_${id}`,
      {kind: "temp", internal: true, initial: ""}
    );
  }

  resolveIdentifier(name, context, node = null) {
    const binding = context.scope.lookup(name);
    if (binding) return binding;
    if (context.withObject) return {type: "with", name, object: context.withObject};
    if (!["undefined", "NaN", "Infinity"].includes(name)) {
      this.diagnostics.error(`未定義の識別子: ${name}`, node, context.module.path);
    }
    return null;
  }

  compileExpression(node, context) {
    if (!node) return {prelude: [], value: literal("")};
    switch (node.type) {
      case "Literal":
        return {
          prelude: [],
          value: literal(
            node.value ?? "",
            typeof node.value === "number" ? "number" :
              typeof node.value === "boolean" ? "boolean" : "text"
          ),
          staticType: node.value === null ? "null" : typeof node.value
        };
      case "Identifier":
        return this.compileIdentifier(node, context);
      case "ThisExpression": {
        const binding = context.scope.lookup("this");
        if (!binding?.variable) {
          this.diagnostics.error("this は class method 内でのみ使用できます", node, context.module.path);
          return {prelude: [], value: literal("")};
        }
        return {
          prelude: [],
          value: this.ir.variableExpression(binding.variable),
          staticObjectShape: binding.staticObjectShape ?? null,
          staticClassInfo: binding.staticClassInfo ?? null,
          staticType: binding.staticType ?? null,
          staticArrayElementType: binding.staticArrayElementType ?? null
        };
      }
      case "BinaryExpression":
        return this.compileBinary(node, context);
      case "LogicalExpression":
        return this.compileLogical(node, context);
      case "UnaryExpression":
        return this.compileUnary(node, context);
      case "UpdateExpression":
        return this.compileUpdate(node, context);
      case "AssignmentExpression":
        return this.compileAssignment(node, context);
      case "ConditionalExpression":
        return this.compileConditional(node, context);
      case "CallExpression":
        return this.compileCall(node, context);
      case "NewExpression":
        return this.compileNew(node, context);
      case "MemberExpression":
        return this.compileMember(node, context);
      case "ArrayExpression":
        return this.compileArray(node, context);
      case "ObjectExpression":
        return this.compileObject(node, context);
      case "SequenceExpression": {
        const prelude = [];
        let value = literal("");
        for (const expression of node.expressions) {
          const lowered = this.compileExpression(expression, context);
          prelude.push(...lowered.prelude);
          value = lowered.value;
        }
        return {prelude, value};
      }
      case "TemplateLiteral":
        return this.compileTemplate(node, context);
      case "AwaitExpression":
        if (!context.functionBinding?.async) {
          this.diagnostics.error(
            "await は async function 内でのみ使用できます",
            node,
            context.module.path
          );
        }
        return this.compileExpression(node.argument, context);
      case "ChainExpression":
        return this.compileOptionalChain(node.expression, context);
      case "FunctionExpression":
      case "ArrowFunctionExpression":
      case "ClassExpression":
        this.diagnostics.error("第一級 function/class 値は未対応です。宣言または変数初期化で使用してください", node, context.module.path);
        return {prelude: [], value: literal("")};
      default:
        this.diagnostics.error(`未対応の式: ${node.type}`, node, context.module.path);
        return {prelude: [], value: literal("")};
    }
  }

  compileOptionalChain(node, context) {
    if (node.type === "CallExpression") {
      return this.compileOptionalCall(node, context);
    }
    if (node.type !== "MemberExpression") {
      this.diagnostics.error(
        `未対応の optional chain: ${node.type}`,
        node,
        context.module.path
      );
      return {prelude: [], value: literal(""), staticType: "undefined"};
    }
    const object = node.object.type === "MemberExpression"
      ? this.compileOptionalChain(node.object, context)
      : this.compileExpression(node.object, context);
    const property = node.computed
      ? this.compileExpression(node.property, context)
      : {prelude: [], value: literal(node.property.name)};
    const active = this.makeTemp(context, "optional_active");
    const result = this.makeTemp(context, "optional_result");
    let condition = object.chainActive ?? booleanLiteral(true);
    if (node.optional) {
      condition = this.runtime.and(
        condition,
        this.runtime.not(this.nullish(object))
      );
    }
    const target = this.makeMemberTarget(
      node,
      {...object, prelude: []},
      property
    );
    const read = this.compileMemberTarget(target, context, propertyName(node));
    return {
      prelude: [
        ...object.prelude,
        this.ir.setVariable(active, condition),
        this.ir.setVariable(result, literal("")),
        this.ir.statement("control_if", {
          CONDITION: this.ir.variableExpression(active),
          SUBSTACK: [
            ...read.prelude,
            this.ir.setVariable(result, read.value)
          ]
        })
      ],
      value: this.ir.variableExpression(result),
      chainActive: this.ir.variableExpression(active),
      staticType: null
    };
  }

  compileOptionalCall(node, context) {
    if (
      node.callee.type !== "MemberExpression" ||
      node.optional ||
      !propertyName(node.callee)
    ) {
      this.diagnostics.error(
        "関数値に対する optional call は未対応です",
        node,
        context.module.path
      );
      return {prelude: [], value: literal(""), staticType: "undefined"};
    }
    const memberName = propertyName(node.callee);
    const object = node.callee.object.type === "MemberExpression"
      ? this.compileOptionalChain(node.callee.object, context)
      : this.compileExpression(node.callee.object, context);
    let condition = object.chainActive ?? booleanLiteral(true);
    if (node.callee.optional) {
      condition = this.runtime.and(
        condition,
        this.runtime.not(this.nullish(object))
      );
    }
    const args = this.lowerArguments(node.arguments, context);
    let call;
    if (object.staticClassInfo) {
      const method = this.lookupInstanceMethod(
        object.staticClassInfo,
        memberName
      );
      if (!method) {
        this.diagnostics.error(
          `method ${memberName} が見つかりません`,
          node,
          context.module.path
        );
        return {prelude: object.prelude, value: literal("")};
      }
      call = this.callProcedure(
        method.procedure,
        method.returnVariable,
        [object.value, ...args.values],
        context,
        `optional_${memberName}`
      );
    } else {
      const dispatcher = this.ensureDispatcher(
        memberName,
        args.values.length
      );
      call = this.callProcedure(
        dispatcher.procedure,
        dispatcher.returnVariable,
        [object.value, ...args.values],
        context,
        `optional_${memberName}`
      );
    }
    const active = this.makeTemp(context, "optional_call_active");
    const result = this.makeTemp(context, "optional_call_result");
    return {
      prelude: [
        ...object.prelude,
        this.ir.setVariable(active, condition),
        this.ir.setVariable(result, literal("")),
        this.ir.statement("control_if", {
          CONDITION: this.ir.variableExpression(active),
          SUBSTACK: [
            ...args.prelude,
            ...call.prelude,
            this.ir.setVariable(result, call.value)
          ]
        })
      ],
      value: this.ir.variableExpression(result),
      chainActive: this.ir.variableExpression(active),
      staticType: null
    };
  }

  compileIdentifier(node, context) {
    if (node.name === "undefined") {
      return {prelude: [], value: literal(""), staticType: "undefined"};
    }
    if (node.name === "NaN") {
      return {prelude: [], value: literal(""), staticType: "number"};
    }
    if (node.name === "Infinity") {
      return {
        prelude: [],
        value: this.runtime.div(literal(1), literal(0)),
        staticType: "number"
      };
    }
    const binding = this.resolveIdentifier(node.name, context, node);
    if (!binding) return {prelude: [], value: literal("")};
    if (binding.type === "variable") {
      const value = this.ir.variableExpression(binding.variable);
      if (binding.staticType) value.staticType = binding.staticType;
      return {
        prelude: [],
        value,
        staticObjectShape: binding.staticObjectShape ?? null,
        staticClassInfo: binding.staticClassInfo ?? null,
        staticType: binding.staticType ?? null,
        staticArrayElementType: binding.staticArrayElementType ?? null
      };
    }
    if (binding.type === "with") {
      return this.callRuntime(
        this.runtime.ensureObjectGet(),
        [binding.object, literal(binding.name)],
        context,
        `with_${binding.name}`
      );
    }
    this.diagnostics.error(`${node.name} は値として使用できません`, node, context.module.path);
    return {prelude: [], value: literal("")};
  }

  lowerPair(leftNode, rightNode, context) {
    const left = this.compileExpression(leftNode, context);
    const right = this.compileExpression(rightNode, context);
    return {
      prelude: [...left.prelude, ...right.prelude],
      left: left.value,
      right: right.value,
      leftType: left.staticType ?? staticExpressionType(leftNode),
      rightType: right.staticType ?? staticExpressionType(rightNode)
    };
  }

  strictEquals(pair) {
    if (
      pair.leftType &&
      pair.rightType &&
      pair.leftType !== pair.rightType
    ) {
      return booleanLiteral(false);
    }
    if (pair.leftType === "string" || pair.rightType === "string") {
      const tag = literal("__js2sb3_string__");
      return this.runtime.eq(
        this.ir.expression("operator_join", {
          STRING1: tag,
          STRING2: pair.left
        }),
        this.ir.expression("operator_join", {
          STRING1: tag,
          STRING2: pair.right
        })
      );
    }
    return this.runtime.eq(pair.left, pair.right);
  }

  compileBinary(node, context) {
    if (node.operator === "instanceof") {
      const object = this.compileExpression(node.left, context);
      if (node.right.type !== "Identifier") {
        this.diagnostics.error("instanceof の右辺は class 識別子だけ対応しています", node.right, context.module.path);
        return {prelude: object.prelude, value: booleanLiteral(false)};
      }
      const binding = context.scope.lookup(node.right.name);
      if (binding?.type !== "class") {
        this.diagnostics.error(`class ${node.right.name} が見つかりません`, node.right, context.module.path);
        return {prelude: object.prelude, value: booleanLiteral(false)};
      }
      if (object.staticClassInfo) {
        return {
          prelude: object.prelude,
          value: literal(
            this.isClassOrSubclass(object.staticClassInfo, binding.classInfo) ? 1 : 0
          ),
          staticType: "boolean"
        };
      }
      const call = this.callRuntime(
        this.runtime.ensureInstanceof(),
        [object.value, literal(binding.classInfo.name)],
        context,
        "instanceof"
      );
      return {
        prelude: [...object.prelude, ...call.prelude],
        value: call.value,
        staticType: "boolean"
      };
    }
    if (node.operator === "in") {
      const key = this.compileExpression(node.left, context);
      const object = this.compileExpression(node.right, context);
      const get = this.callRuntime(
        this.runtime.ensureObjectGet(),
        [object.value, key.value],
        context,
        "property_exists"
      );
      return {
        prelude: [...key.prelude, ...object.prelude, ...get.prelude],
        value: this.runtime.not(this.runtime.eq(get.value, literal(""))),
        staticType: "boolean"
      };
    }
    const pair = this.lowerPair(node.left, node.right, context);
    if (["&", "|", "^", "<<", ">>", ">>>"].includes(node.operator)) {
      const call = this.callRuntime(
        this.runtime.ensureBitwise(node.operator),
        [pair.left, pair.right],
        context,
        "bitwise"
      );
      return {
        prelude: [...pair.prelude, ...call.prelude],
        value: call.value,
        staticType: "number"
      };
    }
    if (node.operator === "+") {
      const concatenate = pair.leftType === "string" || pair.rightType === "string";
      return {
        prelude: pair.prelude,
        value: concatenate
          ? this.ir.expression("operator_join", {STRING1: pair.left, STRING2: pair.right})
          : this.runtime.add(pair.left, pair.right),
        staticType: concatenate ? "string" : "number"
      };
    }
    if (node.operator === "**") {
      return {
        prelude: pair.prelude,
        value: this.runtime.math(
          "e ^",
          this.runtime.mul(this.runtime.math("ln", pair.left), pair.right)
        ),
        staticType: "number"
      };
    }
    if (node.operator === "<=") {
      return {
        prelude: pair.prelude,
        value: this.runtime.not(this.runtime.gt(pair.left, pair.right)),
        staticType: "boolean"
      };
    }
    if (node.operator === ">=") {
      return {
        prelude: pair.prelude,
        value: this.runtime.not(this.runtime.lt(pair.left, pair.right)),
        staticType: "boolean"
      };
    }
    if (node.operator === "===" || node.operator === "!==") {
      const equals = this.strictEquals(pair);
      return {
        prelude: pair.prelude,
        value: node.operator === "!==" ? this.runtime.not(equals) : equals,
        staticType: "boolean"
      };
    }
    if (node.operator === "!=") {
      return {
        prelude: pair.prelude,
        value: this.runtime.not(this.runtime.eq(pair.left, pair.right)),
        staticType: "boolean"
      };
    }
    const mapping = BINARY_OPS[node.operator];
    if (!mapping) {
      this.diagnostics.error(`未対応の二項演算子: ${node.operator}`, node, context.module.path);
      return {prelude: pair.prelude, value: literal(0)};
    }
    return {
      prelude: pair.prelude,
      value: this.ir.expression(mapping[0], {
        [mapping[1]]: pair.left,
        [mapping[2]]: pair.right
      }),
      staticType: [">", "<", "=="].includes(node.operator) ? "boolean" : "number"
    };
  }

  compileLogical(node, context) {
    const left = this.compileExpression(node.left, context);
    const right = this.compileExpression(node.right, context);
    const temp = this.makeTemp(context, "logical");
    let condition;
    let consequent;
    let alternate;
    if (node.operator === "&&") {
      condition = this.truthy(left);
      consequent = [...right.prelude, this.ir.setVariable(temp, right.value)];
      alternate = [this.ir.setVariable(temp, left.value)];
    } else if (node.operator === "||") {
      condition = this.truthy(left);
      consequent = [this.ir.setVariable(temp, left.value)];
      alternate = [...right.prelude, this.ir.setVariable(temp, right.value)];
    } else if (node.operator === "??") {
      condition = this.nullish(left);
      consequent = [...right.prelude, this.ir.setVariable(temp, right.value)];
      alternate = [this.ir.setVariable(temp, left.value)];
    } else {
      this.diagnostics.error(`未対応の論理演算子: ${node.operator}`, node, context.module.path);
      return {prelude: [...left.prelude], value: left.value};
    }
    return {
      prelude: [
        ...left.prelude,
        this.ir.statement("control_if_else", {
          CONDITION: condition,
          SUBSTACK: consequent,
          SUBSTACK2: alternate
        })
      ],
      value: this.ir.variableExpression(temp),
      staticType: left.staticType === right.staticType ? left.staticType : null
    };
  }

  compileUnary(node, context) {
    if (node.operator === "delete") {
      if (node.argument.type !== "MemberExpression") {
        return {prelude: [], value: booleanLiteral(true)};
      }
      const target = this.compileMemberParts(node.argument, context);
      if (target.staticSlot !== null) {
        return {
          prelude: [
            ...target.prelude,
            this.runtime.staticObjectSet(target.object, target.staticSlot, literal(""))
          ],
          value: booleanLiteral(true)
        };
      }
      if (target.staticArrayElement) {
        const arraySet = this.runtime.ensureArraySet();
        return {
          prelude: [
            ...target.prelude,
            this.ir.call(arraySet.procedure, [
              target.object,
              target.property,
              literal("")
            ])
          ],
          value: booleanLiteral(true)
        };
      }
      if (target.staticObjectShape) {
        const call = this.callRuntime(
          this.runtime.ensureStaticObjectDelete(target.staticObjectShape),
          [target.object, target.property],
          context,
          "static_delete"
        );
        return {prelude: [...target.prelude, ...call.prelude], value: call.value};
      }
      const call = this.callRuntime(
        this.runtime.ensureObjectDelete(),
        [target.object, target.property],
        context,
        "delete"
      );
      return {prelude: [...target.prelude, ...call.prelude], value: call.value};
    }
    const argument = this.compileExpression(node.argument, context);
    switch (node.operator) {
      case "!":
        return {
          prelude: argument.prelude,
          value: this.runtime.not(this.truthy(argument)),
          staticType: "boolean"
        };
      case "-":
        return {
          prelude: argument.prelude,
          value: this.runtime.sub(literal(0), argument.value),
          staticType: "number"
        };
      case "+":
        return {
          prelude: argument.prelude,
          value: this.runtime.add(literal(0), argument.value),
          staticType: "number"
        };
      case "void":
        return {prelude: argument.prelude, value: literal(""), staticType: "undefined"};
      case "typeof": {
        let type = argument.staticType ?? "undefined";
        if (type === "null") type = "object";
        if (type === "array") type = "object";
        else {
          const binding = node.argument.type === "Identifier"
            ? context.scope.lookup(node.argument.name)
            : null;
          if (binding?.type === "function") type = "function";
          else if (binding?.type === "class") type = "function";
          else if (binding?.type === "variable" && binding.staticType) {
            type = binding.staticType === "array" ? "object" : binding.staticType;
          } else if (!binding && node.argument.type === "Identifier") {
            type = "undefined";
          }
        }
        return {prelude: argument.prelude, value: literal(type), staticType: "string"};
      }
      case "~":
        {
          const call = this.callRuntime(
            this.runtime.ensureBitwise("^"),
            [argument.value, literal(-1)],
            context,
            "bitwise_not"
          );
          return {
            prelude: [...argument.prelude, ...call.prelude],
            value: call.value,
            staticType: "number"
          };
        }
      default:
        this.diagnostics.error(`未対応の単項演算子: ${node.operator}`, node, context.module.path);
        return {prelude: argument.prelude, value: literal(0)};
    }
  }

  compileUpdate(node, context) {
    const delta = node.operator === "++" ? 1 : -1;
    if (node.argument.type === "Identifier") {
      const binding = this.resolveIdentifier(node.argument.name, context, node.argument);
      if (binding?.type === "variable") {
        const old = node.prefix ? null : this.makeTemp(context, "update_old");
        return {
          prelude: [
            ...(old ? [this.ir.setVariable(old, this.ir.variableExpression(binding.variable))] : []),
            this.ir.changeVariable(binding.variable, literal(delta))
          ],
          value: old
            ? this.ir.variableExpression(old)
            : this.ir.variableExpression(binding.variable)
        };
      }
      if (binding?.type === "with") {
        return this.compileWithUpdate(binding, delta, node.prefix, context);
      }
    }
    if (node.argument.type === "MemberExpression") {
      const target = this.compileMemberParts(node.argument, context);
      if (target.staticSlot !== null) {
        const old = this.makeTemp(context, "update_old");
        const current = this.runtime.staticObjectGet(target.object, target.staticSlot);
        const next = this.runtime.add(this.ir.variableExpression(old), literal(delta));
        return {
          prelude: [
            ...target.prelude,
            this.ir.setVariable(old, current),
            this.runtime.staticObjectSet(target.object, target.staticSlot, next)
          ],
          value: node.prefix ? next : this.ir.variableExpression(old)
        };
      }
      if (target.staticArrayLength) {
        const old = this.makeTemp(context, "update_old");
        const length = this.callRuntime(
          this.runtime.ensureArrayLengthGet(),
          [target.object],
          context,
          "array_length"
        );
        const next = this.runtime.add(this.ir.variableExpression(old), literal(delta));
        return {
          prelude: [
            ...target.prelude,
            ...length.prelude,
            this.ir.setVariable(old, length.value),
            this.ir.call(this.runtime.ensureArraySetLength().procedure, [
              target.object,
              next
            ])
          ],
          value: node.prefix ? next : this.ir.variableExpression(old)
        };
      }
      const getHelper = target.staticArrayElement
        ? this.runtime.ensureArrayGet()
        : target.staticObjectShape
          ? this.runtime.ensureStaticObjectGet(target.staticObjectShape)
          : this.runtime.ensureObjectGet();
      const get = this.callRuntime(
        getHelper,
        [target.object, target.property],
        context,
        "update_get"
      );
      const old = this.makeTemp(context, "update_old");
      const next = this.runtime.add(get.value, literal(delta));
      const set = target.staticArrayElement
        ? this.runtime.ensureArraySet()
        : target.staticObjectShape
          ? this.runtime.ensureStaticObjectSet(target.staticObjectShape)
          : this.runtime.ensureObjectSet();
      const prelude = [
        ...target.prelude,
        ...get.prelude,
        this.ir.setVariable(old, get.value),
        this.ir.call(set.procedure, [target.object, target.property, next])
      ];
      return {
        prelude,
        value: node.prefix ? next : this.ir.variableExpression(old)
      };
    }
    this.diagnostics.error("更新演算子の左辺が未対応です", node.argument, context.module.path);
    return {prelude: [], value: literal(0)};
  }

  compileWithUpdate(binding, delta, prefix, context) {
    const get = this.callRuntime(
      this.runtime.ensureObjectGet(),
      [binding.object, literal(binding.name)],
      context,
      "with_update_get"
    );
    const old = this.makeTemp(context, "with_update_old");
    const next = this.runtime.add(get.value, literal(delta));
    const set = this.runtime.ensureObjectSet();
    return {
      prelude: [
        ...get.prelude,
        this.ir.setVariable(old, get.value),
        this.ir.call(set.procedure, [binding.object, literal(binding.name), next])
      ],
      value: prefix ? next : this.ir.variableExpression(old)
    };
  }

  compileAssignment(node, context) {
    if (node.left.type === "Identifier") {
      const binding = this.resolveIdentifier(node.left.name, context, node.left);
      if (binding?.type === "variable") {
        if (binding.kind === "const") {
          this.diagnostics.error(`const ${binding.name} には再代入できません`, node, context.module.path);
        }
        if (["&&=", "||=", "??="].includes(node.operator)) {
          return this.compileLogicalVariableAssignment(
            binding,
            node,
            context
          );
        }
        const right = this.compileExpression(node.right, context);
        if (node.operator === "=") {
          binding.staticType = right.staticType ?? binding.staticType;
          binding.staticArrayElementType =
            right.staticArrayElementType ??
            binding.staticArrayElementType;
          binding.staticObjectShape =
            right.staticObjectShape ??
            binding.staticObjectShape;
          binding.staticClassInfo =
            right.staticClassInfo ??
            binding.staticClassInfo;
        }
        let value = right.value;
        let operationPrelude = [];
        const operator = assignmentOperator(node.operator);
        if (["&", "|", "^", "<<", ">>", ">>>"].includes(operator)) {
          const call = this.callRuntime(
            this.runtime.ensureBitwise(operator),
            [this.ir.variableExpression(binding.variable), right.value],
            context,
            "bitwise_assignment"
          );
          operationPrelude = call.prelude;
          value = call.value;
        } else if (node.operator !== "=") {
          value = this.combineAssignment(
            operator,
            this.ir.variableExpression(binding.variable),
            right.value,
            node,
            context,
            binding.staticType,
            right.staticType
          );
        }
        return {
          prelude: [
            ...right.prelude,
            ...operationPrelude,
            this.ir.setVariable(binding.variable, value)
          ],
          value: this.ir.variableExpression(binding.variable)
        };
      }
      if (binding?.type === "with") {
        return this.compileWithAssignment(binding, node, context);
      }
    }
    if (node.left.type === "MemberExpression") {
      const target = this.compileMemberParts(node.left, context);
      let current = null;
      let getPrelude = [];
      if (node.operator !== "=") {
        if (target.staticSlot !== null) {
          const currentTemp = this.makeTemp(context, "assigned_current");
          getPrelude = [this.ir.setVariable(
            currentTemp,
            this.runtime.staticObjectGet(target.object, target.staticSlot)
          )];
          current = this.ir.variableExpression(currentTemp);
        } else if (target.staticArrayLength) {
          const currentTemp = this.makeTemp(context, "assigned_current");
          const length = this.callRuntime(
            this.runtime.ensureArrayLengthGet(),
            [target.object],
            context,
            "array_length"
          );
          getPrelude = [
            ...length.prelude,
            this.ir.setVariable(currentTemp, length.value)
          ];
          current = this.ir.variableExpression(currentTemp);
        } else {
          const get = this.callRuntime(
            target.staticArrayElement
              ? this.runtime.ensureArrayGet()
              : target.staticObjectShape
                ? this.runtime.ensureStaticObjectGet(target.staticObjectShape)
              : this.runtime.ensureObjectGet(),
            [target.object, target.property],
            context,
            "assign_get"
          );
          current = get.value;
          getPrelude = get.prelude;
        }
      }
      const right = this.compileExpression(node.right, context);
      const operator = assignmentOperator(node.operator);
      let value = right.value;
      let operationPrelude = [];
      if (["&", "|", "^", "<<", ">>", ">>>"].includes(operator)) {
        const call = this.callRuntime(
          this.runtime.ensureBitwise(operator),
          [current, right.value],
          context,
          "bitwise_member_assignment"
        );
        operationPrelude = call.prelude;
        value = call.value;
      } else if (node.operator !== "=") {
        value = this.combineAssignment(
          operator,
          current,
          right.value,
          node,
          context,
          target.staticPropertyType ??
            target.staticArrayElementType ??
            target.staticDynamicPropertyType,
          right.staticType
        );
      }
      const temp = this.makeTemp(context, "assigned_value");
      let setStatement;
      if (target.staticSlot !== null) {
        setStatement = this.runtime.staticObjectSet(
          target.object,
          target.staticSlot,
          this.ir.variableExpression(temp)
        );
      } else if (target.staticArrayLength) {
        setStatement = this.ir.call(this.runtime.ensureArraySetLength().procedure, [
          target.object,
          this.ir.variableExpression(temp)
        ]);
      } else if (target.staticArrayElement) {
        setStatement = this.ir.call(this.runtime.ensureArraySet().procedure, [
          target.object,
          target.property,
          this.ir.variableExpression(temp)
        ]);
      } else if (target.staticObjectShape) {
        setStatement = this.ir.call(
          this.runtime.ensureStaticObjectSet(target.staticObjectShape).procedure,
          [
            target.object,
            target.property,
            this.ir.variableExpression(temp)
          ]
        );
      } else {
        setStatement = this.ir.call(this.runtime.ensureObjectSet().procedure, [
          target.object,
          target.property,
          this.ir.variableExpression(temp)
        ]);
      }
      return {
        prelude: [
          ...target.prelude,
          ...getPrelude,
          ...right.prelude,
          ...operationPrelude,
          this.ir.setVariable(temp, value),
          setStatement
        ],
        value: this.ir.variableExpression(temp)
      };
    }
    this.diagnostics.error("代入の左辺が未対応です", node.left, context.module.path);
    return this.compileExpression(node.right, context);
  }

  compileLogicalVariableAssignment(binding, node, context) {
    const current = {
      prelude: [],
      value: this.ir.variableExpression(binding.variable),
      staticType: binding.staticType ?? null
    };
    const right = this.compileExpression(node.right, context);
    const assign = [
      ...right.prelude,
      this.ir.setVariable(binding.variable, right.value)
    ];
    let condition;
    if (node.operator === "&&=") condition = this.truthy(current);
    else if (node.operator === "||=") {
      condition = this.runtime.not(this.truthy(current));
    } else {
      condition = this.nullish(current);
    }
    if (
      binding.staticType === "null" ||
      binding.staticType === "undefined"
    ) {
      binding.staticType = right.staticType ?? binding.staticType;
    } else if (right.staticType && right.staticType !== binding.staticType) {
      binding.staticType = null;
    }
    return {
      prelude: [this.ir.statement("control_if", {
        CONDITION: condition,
        SUBSTACK: assign
      })],
      value: this.ir.variableExpression(binding.variable),
      staticType: binding.staticType ?? null
    };
  }

  compileWithAssignment(binding, node, context) {
    const right = this.compileExpression(node.right, context);
    let value = right.value;
    const prelude = [...right.prelude];
    if (node.operator !== "=") {
      const get = this.callRuntime(
        this.runtime.ensureObjectGet(),
        [binding.object, literal(binding.name)],
        context,
        "with_assign_get"
      );
      prelude.unshift(...get.prelude);
      value = this.combineAssignment(
        assignmentOperator(node.operator),
        get.value,
        right.value,
        node,
        context
      );
    }
    const temp = this.makeTemp(context, "with_assigned");
    prelude.push(
      this.ir.setVariable(temp, value),
      this.ir.call(this.runtime.ensureObjectSet().procedure, [
        binding.object,
        literal(binding.name),
        this.ir.variableExpression(temp)
      ])
    );
    return {prelude, value: this.ir.variableExpression(temp)};
  }

  combineAssignment(
    operator,
    left,
    right,
    node,
    context,
    leftType = null,
    rightType = null
  ) {
    const fake = {
      type: "BinaryExpression",
      operator,
      left: {type: "Literal", value: 0},
      right: {type: "Literal", value: 0},
      loc: node.loc
    };
    if (operator === "+") {
      return leftType === "string" || rightType === "string"
        ? this.ir.expression("operator_join", {STRING1: left, STRING2: right})
        : this.runtime.add(left, right);
    }
    if (operator === "-") return this.runtime.sub(left, right);
    if (operator === "*") return this.runtime.mul(left, right);
    if (operator === "/") return this.runtime.div(left, right);
    if (operator === "%") return this.runtime.mod(left, right);
    if (operator === "**") {
      return this.runtime.math("e ^", this.runtime.mul(this.runtime.math("ln", left), right));
    }
    this.diagnostics.error(`未対応の複合代入: ${node.operator}`, fake, context.module.path);
    return right;
  }

  compileConditional(node, context) {
    const test = this.compileExpression(node.test, context);
    const consequent = this.compileExpression(node.consequent, context);
    const alternate = this.compileExpression(node.alternate, context);
    const temp = this.makeTemp(context, "conditional");
    return {
      prelude: [
        ...test.prelude,
        this.ir.statement("control_if_else", {
          CONDITION: this.truthy(test),
          SUBSTACK: [...consequent.prelude, this.ir.setVariable(temp, consequent.value)],
          SUBSTACK2: [...alternate.prelude, this.ir.setVariable(temp, alternate.value)]
        })
      ],
      value: this.ir.variableExpression(temp),
      staticType: consequent.staticType === alternate.staticType
        ? consequent.staticType
        : null
    };
  }

  lowerArguments(argumentNodes, context) {
    const prelude = [];
    const values = [];
    for (const argument of argumentNodes) {
      if (argument.type === "SpreadElement") {
        this.diagnostics.error("一般の spread 引数は未対応です", argument, context.module.path);
        continue;
      }
      const lowered = this.compileExpression(argument, context);
      prelude.push(...lowered.prelude);
      values.push(lowered.value);
    }
    return {prelude, values};
  }

  callProcedure(procedure, returnVariable, args, context, hint = "call") {
    const temp = returnVariable ? this.makeTemp(context, `${hint}_result`) : null;
    return {
      prelude: [
        this.ir.call(procedure, args),
        ...(temp ? [this.ir.setVariable(temp, this.ir.variableExpression(returnVariable))] : [])
      ],
      value: temp ? this.ir.variableExpression(temp) : literal("")
    };
  }

  callRuntime(helper, args, context, hint) {
    return this.callProcedure(
      helper.procedure,
      helper.returnVariable,
      args,
      context,
      hint
    );
  }

  compileCall(node, context) {
    if (node.callee.type === "Identifier") {
      const name = node.callee.name;
      if (name === "say" || name === "wait" || name === "ask") {
        return this.compileScratchBuiltin(name, node.arguments, context);
      }
      if (name === "canvas2d" || name === "renderCanvas2D") {
        return this.compileCanvas2D(node.arguments, context, node);
      }
      const binding = this.resolveIdentifier(name, context, node.callee);
      if (binding?.type === "function") {
        const args = this.lowerArguments(node.arguments, context);
        if (binding.intrinsic === "string_length") {
          return {
            prelude: args.prelude,
            value: this.ir.expression("operator_length", {
              STRING: args.values[0] ?? literal("")
            }),
            staticType: "number"
          };
        }
        const call = this.callProcedure(
          binding.procedure,
          binding.returnVariable,
          args.values,
          context,
          name
        );
        return {
          prelude: [...args.prelude, ...call.prelude],
          value: call.value,
          staticType: binding.returnStaticType ?? null,
          staticObjectShape: binding.returnStaticObjectShape ?? null
        };
      }
      if (binding?.type === "with") {
        this.diagnostics.error("with 内の動的関数呼び出しは未対応です", node, context.module.path);
        return {prelude: [], value: literal("")};
      }
      return {prelude: [], value: literal("")};
    }
    if (node.callee.type === "Super") {
      return this.compileSuperConstructor(node, context);
    }
    if (node.callee.type !== "MemberExpression") {
      this.diagnostics.error("この関数呼び出し形式は未対応です", node, context.module.path);
      return {prelude: [], value: literal("")};
    }
    const memberName = propertyName(node.callee);
    if (
      node.callee.object.type === "Identifier" &&
      (node.callee.object.name === "canvas2d" || node.callee.object.name === "Canvas2D") &&
      (memberName === "render" || memberName === "draw")
    ) {
      return this.compileCanvas2D(node.arguments, context, node);
    }
    if (
      node.callee.object.type === "Identifier" &&
      node.callee.object.name === "Math" &&
      memberName
    ) {
      return this.compileMathCall(memberName, node.arguments, context, node);
    }
    if (
      node.callee.object.type === "Identifier" &&
      node.callee.object.name === "console" &&
      memberName === "log"
    ) {
      return this.compileScratchBuiltin("say", node.arguments, context);
    }
    if (node.callee.object.type === "Super" && memberName) {
      return this.compileSuperMethod(memberName, node.arguments, context, node);
    }
    if (
      node.callee.object.type === "Identifier" &&
      memberName
    ) {
      const objectBinding = context.scope.lookup(node.callee.object.name);
      if (objectBinding?.type === "namespace") {
        const exported = objectBinding.exports.get(memberName);
        if (exported?.type !== "function") {
          this.diagnostics.error(`${node.callee.object.name}.${memberName} は関数ではありません`, node, context.module.path);
          return {prelude: [], value: literal("")};
        }
        const args = this.lowerArguments(node.arguments, context);
        const call = this.callProcedure(
          exported.procedure,
          exported.returnVariable,
          args.values,
          context,
          memberName
        );
        return {
          prelude: [...args.prelude, ...call.prelude],
          value: call.value,
          staticType: exported.returnStaticType ?? null,
          staticObjectShape: exported.returnStaticObjectShape ?? null
        };
      }
      if (objectBinding?.type === "class") {
        const method = objectBinding.classInfo.methods.get(`static:${memberName}`);
        if (!method) {
          this.diagnostics.error(`static method ${memberName} が見つかりません`, node, context.module.path);
          return {prelude: [], value: literal("")};
        }
        const args = this.lowerArguments(node.arguments, context);
        const call = this.callProcedure(
          method.procedure,
          method.returnVariable,
          args.values,
          context,
          memberName
        );
        return {prelude: [...args.prelude, ...call.prelude], value: call.value};
      }
    }
    const receiverBinding = node.callee.object.type === "Identifier"
      ? context.scope.lookup(node.callee.object.name)
      : null;
    const receiverType =
      receiverBinding?.staticType ??
      staticExpressionType(node.callee.object);
    if (receiverType === "array" && memberName === "push") {
      return this.compileArrayPush(
        node.callee.object,
        node.arguments,
        context
      );
    }
    if (receiverType === "array" && memberName) {
      this.diagnostics.error(
        `未対応の Array method: ${memberName}`,
        node,
        context.module.path
      );
      return {prelude: [], value: literal("")};
    }
    if (memberName === "charAt") {
      const object = this.compileExpression(node.callee.object, context);
      const index = this.lowerArguments(node.arguments, context);
      return {
        prelude: [...object.prelude, ...index.prelude],
        staticType: "string",
        value: this.ir.expression("operator_letter_of", {
          LETTER: this.runtime.add(index.values[0] ?? literal(0), literal(1)),
          STRING: object.value
        })
      };
    }
    if (!memberName) {
      this.diagnostics.error("computed method 呼び出しは未対応です", node, context.module.path);
      return {prelude: [], value: literal("")};
    }
    const object = this.compileExpression(node.callee.object, context);
    const args = this.lowerArguments(node.arguments, context);
    if (object.staticClassInfo) {
      const method = this.lookupInstanceMethod(object.staticClassInfo, memberName);
      if (!method) {
        this.diagnostics.error(
          `method ${memberName} が見つかりません`,
          node,
          context.module.path
        );
        return {prelude: [...object.prelude, ...args.prelude], value: literal("")};
      }
      const call = this.callProcedure(
        method.procedure,
        method.returnVariable,
        [object.value, ...args.values],
        context,
        `method_${memberName}`
      );
      return {
        prelude: [...object.prelude, ...args.prelude, ...call.prelude],
        value: call.value
      };
    }
    const dispatcher = this.ensureDispatcher(memberName, args.values.length);
    const call = this.callProcedure(
      dispatcher.procedure,
      dispatcher.returnVariable,
      [object.value, ...args.values],
      context,
      `method_${memberName}`
    );
    return {
      prelude: [...object.prelude, ...args.prelude, ...call.prelude],
      value: call.value
    };
  }

  compileArrayPush(objectNode, argumentNodes, context) {
    const object = this.compileExpression(objectNode, context);
    const args = this.lowerArguments(argumentNodes, context);
    const length = this.callRuntime(
      this.runtime.ensureArrayLengthGet(),
      [object.value],
      context,
      "array_push_length"
    );
    const originalLength = this.makeTemp(context, "array_push_start");
    const set = this.runtime.ensureArraySet();
    const prelude = [
      ...object.prelude,
      ...args.prelude,
      ...length.prelude,
      this.ir.setVariable(originalLength, length.value)
    ];
    args.values.forEach((value, index) => {
      prelude.push(this.ir.call(set.procedure, [
        object.value,
        this.runtime.add(
          this.ir.variableExpression(originalLength),
          literal(index)
        ),
        value
      ]));
    });
    return {
      prelude,
      value: this.runtime.add(
        this.ir.variableExpression(originalLength),
        literal(args.values.length)
      ),
      staticType: "number"
    };
  }

  compileCanvas2D(argumentNodes, context, node) {
    if (argumentNodes.length === 0) {
      this.diagnostics.error(
        "canvas2d には framebuffer 配列が必要です",
        node,
        context.module.path
      );
      return {prelude: [], value: literal("")};
    }
    const args = this.lowerArguments(argumentNodes, context);
    const renderer = this.runtime.ensureCanvas2DRenderer();
    return {
      prelude: [
        ...args.prelude,
        this.ir.call(renderer.procedure, [
          args.values[0],
          args.values[1] ?? literal(480),
          args.values[2] ?? literal(360)
        ])
      ],
      value: literal("")
    };
  }

  compileScratchBuiltin(name, argumentNodes, context) {
    const args = this.lowerArguments(argumentNodes, context);
    if (name === "wait") {
      return {
        prelude: [
          ...args.prelude,
          this.ir.statement("control_wait", {DURATION: args.values[0] ?? literal(0)})
        ],
        value: literal("")
      };
    }
    if (name === "ask") {
      return {
        prelude: [
          ...args.prelude,
          this.ir.statement("sensing_askandwait", {QUESTION: args.values[0] ?? literal("")})
        ],
        value: this.ir.expression("sensing_answer")
      };
    }
    let message = args.values[0] ?? literal("");
    for (let index = 1; index < args.values.length; index += 1) {
      message = this.ir.expression("operator_join", {
        STRING1: this.ir.expression("operator_join", {
          STRING1: message,
          STRING2: literal(" ")
        }),
        STRING2: args.values[index]
      });
    }
    return {
      prelude: [
        ...args.prelude,
        this.ir.statement("looks_say", {MESSAGE: message})
      ],
      value: literal("")
    };
  }

  compileSuperConstructor(node, context) {
    const parent = context.currentClass?.parent;
    if (!parent || !context.currentMethod?.constructor) {
      this.diagnostics.error("super() は派生 class の constructor 内でのみ使用できます", node, context.module.path);
      return {prelude: [], value: literal("")};
    }
    const thisBinding = context.scope.lookup("this");
    const args = this.lowerArguments(node.arguments, context);
    const constructor = parent.methods.get("constructor");
    return {
      prelude: [
        ...args.prelude,
        this.ir.call(constructor.procedure, [
          this.ir.variableExpression(thisBinding.variable),
          ...args.values
        ])
      ],
      value: this.ir.variableExpression(thisBinding.variable)
    };
  }

  compileSuperMethod(name, argumentNodes, context, node) {
    let parent = context.currentClass?.parent;
    let method = null;
    while (parent && !method) {
      method = parent.methods.get(name);
      parent = method ? parent : parent.parent;
    }
    if (!method) {
      this.diagnostics.error(`super method ${name} が見つかりません`, node, context.module.path);
      return {prelude: [], value: literal("")};
    }
    const thisBinding = context.scope.lookup("this");
    const args = this.lowerArguments(argumentNodes, context);
    const call = this.callProcedure(
      method.procedure,
      method.returnVariable,
      [this.ir.variableExpression(thisBinding.variable), ...args.values],
      context,
      `super_${name}`
    );
    return {prelude: [...args.prelude, ...call.prelude], value: call.value};
  }

  compileMathCall(name, argumentNodes, context, node) {
    let nodes = argumentNodes;
    if (
      name === "sumPrecise" &&
      argumentNodes.length === 1 &&
      argumentNodes[0].type === "ArrayExpression"
    ) {
      nodes = argumentNodes[0].elements.filter(Boolean);
    }
    const args = this.lowerArguments(nodes, context);
    const a = args.values[0] ?? literal(0);
    const b = args.values[1] ?? literal(0);
    const unary = operator => ({
      prelude: args.prelude,
      value: this.runtime.math(operator, a)
    });
    const degrees = value => this.runtime.div(
      this.runtime.mul(value, literal(180)),
      literal(MATH_CONSTANTS.PI)
    );
    const radians = value => this.runtime.div(
      this.runtime.mul(value, literal(MATH_CONSTANTS.PI)),
      literal(180)
    );
    const exp = value => this.runtime.math("e ^", value);
    const ln = value => this.runtime.math("ln", value);
    switch (name) {
      case "abs": return unary("abs");
      case "ceil": return unary("ceiling");
      case "floor": return unary("floor");
      case "round": return {prelude: args.prelude, value: this.runtime.round(a)};
      case "sqrt": return unary("sqrt");
      case "exp": return unary("e ^");
      case "log": return unary("ln");
      case "log10": return unary("log");
      case "sin": return {prelude: args.prelude, value: this.runtime.math("sin", degrees(a))};
      case "cos": return {prelude: args.prelude, value: this.runtime.math("cos", degrees(a))};
      case "tan": return {prelude: args.prelude, value: this.runtime.math("tan", degrees(a))};
      case "asin": return {prelude: args.prelude, value: radians(this.runtime.math("asin", a))};
      case "acos": return {prelude: args.prelude, value: radians(this.runtime.math("acos", a))};
      case "atan": return {prelude: args.prelude, value: radians(this.runtime.math("atan", a))};
      case "acosh":
        return {
          prelude: args.prelude,
          value: ln(this.runtime.add(
            a,
            this.runtime.math("sqrt", this.runtime.sub(this.runtime.mul(a, a), literal(1)))
          ))
        };
      case "asinh":
        return {
          prelude: args.prelude,
          value: ln(this.runtime.add(
            a,
            this.runtime.math("sqrt", this.runtime.add(this.runtime.mul(a, a), literal(1)))
          ))
        };
      case "atan2":
        return {
          prelude: args.prelude,
          value: this.runtime.add(
            radians(this.runtime.math("atan", this.runtime.div(a, b))),
            this.runtime.mul(this.runtime.lt(b, literal(0)), literal(MATH_CONSTANTS.PI))
          )
        };
      case "atanh":
        return {
          prelude: args.prelude,
          value: this.runtime.mul(
            literal(0.5),
            ln(this.runtime.div(
              this.runtime.add(literal(1), a),
              this.runtime.sub(literal(1), a)
            ))
          )
        };
      case "cbrt":
        return {prelude: args.prelude, value: exp(this.runtime.div(ln(a), literal(3)))};
      case "cosh":
        return {
          prelude: args.prelude,
          value: this.runtime.mul(
            literal(0.5),
            this.runtime.add(exp(a), exp(this.runtime.sub(literal(0), a)))
          )
        };
      case "expm1":
        return {prelude: args.prelude, value: this.runtime.sub(exp(a), literal(1))};
      case "hypot":
        return {
          prelude: args.prelude,
          value: this.runtime.math(
            "sqrt",
            args.values.reduce(
              (sum, value) => this.runtime.add(
                sum,
                this.runtime.mul(value, value)
              ),
              literal(0)
            )
          )
        };
      case "log1p":
        return {prelude: args.prelude, value: ln(this.runtime.add(literal(1), a))};
      case "log2":
        return {prelude: args.prelude, value: this.runtime.div(ln(a), literal(MATH_CONSTANTS.LN2))};
      case "pow":
        return {
          prelude: args.prelude,
          value: exp(this.runtime.mul(ln(a), b))
        };
      case "random":
        return {
          prelude: args.prelude,
          value: this.ir.expression("operator_random", {
            FROM: literal(0.0),
            TO: literal(1.0)
          })
        };
      case "sign":
        return {
          prelude: args.prelude,
          value: this.runtime.sub(
            this.runtime.gt(a, literal(0)),
            this.runtime.lt(a, literal(0))
          )
        };
      case "sinh":
        return {
          prelude: args.prelude,
          value: this.runtime.mul(
            this.runtime.sub(exp(a), exp(this.runtime.sub(literal(0), a))),
            literal(0.5)
          )
        };
      case "tanh": {
        const positive = exp(a);
        const negative = exp(this.runtime.sub(literal(0), a));
        return {
          prelude: args.prelude,
          value: this.runtime.div(
            this.runtime.sub(positive, negative),
            this.runtime.add(positive, negative)
          )
        };
      }
      case "max":
      case "min": {
        const helper = this.runtime.ensureExtrema(name, args.values.length);
        const call = this.callRuntime(helper, args.values, context, `Math_${name}`);
        return {prelude: [...args.prelude, ...call.prelude], value: call.value};
      }
      case "sumPrecise": {
        const helper = this.runtime.ensureSumPrecise(args.values.length);
        const call = this.callRuntime(helper, args.values, context, "Math_sumPrecise");
        return {prelude: [...args.prelude, ...call.prelude], value: call.value};
      }
      case "trunc":
      case "clz32":
      case "fround":
      case "f16round": {
        const helper = this.runtime.ensureUnaryMathHelper(name);
        const call = this.callRuntime(helper, [a], context, `Math_${name}`);
        return {prelude: [...args.prelude, ...call.prelude], value: call.value};
      }
      case "imul": {
        const helper = this.runtime.ensureImul();
        const call = this.callRuntime(helper, [a, b], context, "Math_imul");
        return {prelude: [...args.prelude, ...call.prelude], value: call.value};
      }
      default:
        this.diagnostics.error(`未対応の Math 関数: Math.${name}`, node, context.module.path);
        return {prelude: args.prelude, value: literal(0)};
    }
  }

  compileNew(node, context) {
    if (node.callee.type !== "Identifier") {
      this.diagnostics.error("new の対象は class 識別子だけ対応しています", node, context.module.path);
      return {prelude: [], value: literal("")};
    }
    const binding = context.scope.lookup(node.callee.name);
    if (binding?.type !== "class") {
      this.diagnostics.error(`class ${node.callee.name} が見つかりません`, node, context.module.path);
      return {prelude: [], value: literal("")};
    }
    const args = this.lowerArguments(node.arguments, context);
    const staticShape = binding.classInfo.staticObjectShape;
    const allocation = staticShape
      ? this.allocateStaticShape(
        staticShape,
        context,
        `new_${binding.classInfo.name}_object`
      )
      : this.callRuntime(
        this.runtime.ensureObjectNew(),
        [literal(binding.classInfo.name)],
        context,
        `new_${binding.classInfo.name}`
      );
    const object = staticShape
      ? null
      : this.makeTemp(context, `new_${binding.classInfo.name}_object`);
    const constructor = binding.classInfo.methods.get("constructor");
    const objectValue = staticShape
      ? allocation.value
      : this.ir.variableExpression(object);
    return {
      prelude: [
        ...args.prelude,
        ...allocation.prelude,
        ...(object ? [this.ir.setVariable(object, allocation.value)] : []),
        this.ir.call(constructor.procedure, [
          objectValue,
          ...args.values
        ])
      ],
      value: objectValue,
      staticObjectShape: staticShape ?? null,
      staticClassInfo: staticShape ? binding.classInfo : null
    };
  }

  compileMemberParts(node, context) {
    const object = this.compileExpression(node.object, context);
    const property = node.computed
      ? this.compileExpression(node.property, context)
      : {prelude: [], value: literal(node.property.name)};
    return this.makeMemberTarget(node, object, property);
  }

  makeMemberTarget(node, object, property) {
    const name = propertyName(node);
    const staticSlot = object.staticObjectShape && name !== null
      ? object.staticObjectShape.slots.get(name) ?? null
      : null;
    const staticPropertyType = object.staticObjectShape && name !== null
      ? object.staticObjectShape.propertyTypes?.get(name) ?? null
      : null;
    const propertyTypes = object.staticObjectShape
      ? object.staticObjectShape.properties.map(property => (
        object.staticObjectShape.propertyTypes?.get(property) ?? null
      ))
      : [];
    const staticDynamicPropertyType = (
      propertyTypes.length > 0 &&
      propertyTypes[0] !== null &&
      propertyTypes.every(type => type === propertyTypes[0])
    ) ? propertyTypes[0] : null;
    const staticArrayLength = object.staticType === "array" && name === "length";
    const staticArrayElement = (
      object.staticType === "array" &&
      node.computed &&
      name !== "length"
    );
    return {
      prelude: [...object.prelude, ...property.prelude],
      object: object.value,
      property: property.value,
      staticSlot,
      staticObjectShape: object.staticObjectShape ?? null,
      staticPropertyType,
      staticDynamicPropertyType,
      staticArrayLength,
      staticArrayElement,
      staticArrayElementType: object.staticArrayElementType ?? null
    };
  }

  compileMemberTarget(target, context, name = null) {
    if (target.staticSlot !== null) {
      const value = this.makeTemp(context, "static_property");
      return {
        prelude: [
          ...target.prelude,
          this.ir.setVariable(
            value,
            this.runtime.staticObjectGet(target.object, target.staticSlot)
          )
        ],
        value: this.ir.variableExpression(value),
        staticType: target.staticPropertyType
      };
    }
    if (target.staticArrayLength) {
      const length = this.callRuntime(
        this.runtime.ensureArrayLengthGet(),
        [target.object],
        context,
        "array_length"
      );
      return {
        prelude: [...target.prelude, ...length.prelude],
        value: length.value,
        staticType: "number"
      };
    }
    if (target.staticArrayElement) {
      const get = this.callRuntime(
        this.runtime.ensureArrayGet(),
        [target.object, target.property],
        context,
        "array_get"
      );
      return {
        prelude: [...target.prelude, ...get.prelude],
        value: get.value,
        staticType: target.staticArrayElementType
      };
    }
    if (target.staticObjectShape) {
      const get = this.callRuntime(
        this.runtime.ensureStaticObjectGet(target.staticObjectShape),
        [target.object, target.property],
        context,
        "static_property_get"
      );
      return {
        prelude: [...target.prelude, ...get.prelude],
        value: get.value,
        staticType: target.staticDynamicPropertyType
      };
    }
    const get = this.callRuntime(
      this.runtime.ensureObjectGet(),
      [target.object, target.property],
      context,
      `get_${name ?? "property"}`
    );
    return {
      prelude: [...target.prelude, ...get.prelude],
      value: get.value
    };
  }

  compileMember(node, context) {
    const name = propertyName(node);
    if (
      node.object.type === "Identifier" &&
      node.object.name === "Math" &&
      name &&
      Object.hasOwn(MATH_CONSTANTS, name)
    ) {
      return {prelude: [], value: literal(MATH_CONSTANTS[name])};
    }
    if (node.object.type === "Identifier" && name) {
      const binding = context.scope.lookup(node.object.name);
      if (binding?.type === "namespace") {
        const target = binding.exports.get(name);
        if (!target) {
          this.diagnostics.error(`${node.object.name}.${name} は export されていません`, node, context.module.path);
          return {prelude: [], value: literal("")};
        }
        if (target.type === "variable") {
          return {prelude: [], value: this.ir.variableExpression(target.variable)};
        }
        this.diagnostics.error("function/class 自体を値として扱うことはできません", node, context.module.path);
        return {prelude: [], value: literal("")};
      }
    }
    if (
      name === "length" &&
      (
        node.object.type === "Literal" && typeof node.object.value === "string" ||
        node.object.type === "TemplateLiteral"
      )
    ) {
      const object = this.compileExpression(node.object, context);
      return {
        prelude: object.prelude,
        value: this.ir.expression("operator_length", {STRING: object.value}),
        staticType: "number"
      };
    }
    const objectBinding = node.object.type === "Identifier"
      ? context.scope.lookup(node.object.name)
      : null;
    const knownString = (
      node.object.type === "Literal" && typeof node.object.value === "string"
    ) || node.object.type === "TemplateLiteral" || objectBinding?.staticType === "string";
    if (name === "length" && knownString) {
      const object = this.compileExpression(node.object, context);
      return {
        prelude: object.prelude,
        value: this.ir.expression("operator_length", {STRING: object.value}),
        staticType: "number"
      };
    }
    if (node.computed && knownString) {
      const object = this.compileExpression(node.object, context);
      const index = this.compileExpression(node.property, context);
      return {
        prelude: [...object.prelude, ...index.prelude],
        value: this.ir.expression("operator_letter_of", {
          LETTER: this.runtime.add(index.value, literal(1)),
          STRING: object.value
        })
      };
    }
    const target = this.compileMemberParts(node, context);
    return this.compileMemberTarget(target, context, name);
  }

  compileArray(node, context) {
    const allocation = this.callRuntime(
      this.runtime.ensureArrayNew(),
      [literal(node.elements.length)],
      context,
      "new_array"
    );
    const object = this.makeTemp(context, "array");
    const arraySet = this.runtime.ensureArraySet();
    const body = [
      ...allocation.prelude,
      this.ir.setVariable(object, allocation.value)
    ];
    let elementStaticType = null;
    let mixedElementTypes = false;
    let length = 0;
    for (const element of node.elements) {
      if (!element) {
        length += 1;
        continue;
      }
      if (element.type === "SpreadElement") {
        this.diagnostics.error("array spread は未対応です", element, context.module.path);
        continue;
      }
      const lowered = this.compileExpression(element, context);
      if (lowered.staticType) {
        if (elementStaticType && elementStaticType !== lowered.staticType) {
          mixedElementTypes = true;
        } else {
          elementStaticType = lowered.staticType;
        }
      } else {
        mixedElementTypes = true;
      }
      body.push(
        ...lowered.prelude,
        this.ir.call(
          arraySet.procedure,
          [
          this.ir.variableExpression(object),
          literal(length),
          lowered.value
          ]
        )
      );
      length += 1;
    }
    return {
      prelude: body,
      value: this.ir.variableExpression(object),
      staticType: "array",
      staticArrayElementType: mixedElementTypes ? null : elementStaticType
    };
  }

  compileObject(node, context) {
    const staticShape = this.staticObjectShapes.get(node);
    if (staticShape) return this.compileStaticObject(node, context, staticShape);
    const allocation = this.callRuntime(
      this.runtime.ensureObjectNew(),
      [literal("Object")],
      context,
      "new_object"
    );
    const object = this.makeTemp(context, "object");
    const body = [
      ...allocation.prelude,
      this.ir.setVariable(object, allocation.value)
    ];
    const setHelper = this.runtime.ensureObjectSet();
    for (const property of node.properties) {
      if (property.type === "SpreadElement") {
        this.diagnostics.error("object spread は未対応です", property, context.module.path);
        continue;
      }
      if (property.kind !== "init" || property.method) {
        this.diagnostics.error("object getter/setter/method は未対応です", property, context.module.path);
        continue;
      }
      const key = property.computed
        ? this.compileExpression(property.key, context)
        : {
          prelude: [],
          value: literal(
            property.key.type === "Identifier" ? property.key.name : String(property.key.value)
          )
        };
      const value = this.compileExpression(property.value, context);
      body.push(
        ...key.prelude,
        ...value.prelude,
        this.ir.call(setHelper.procedure, [
          this.ir.variableExpression(object),
          key.value,
          value.value
        ])
      );
    }
    return {prelude: body, value: this.ir.variableExpression(object)};
  }

  compileStaticObject(node, context, shape) {
    const allocation = this.allocateStaticShape(shape, context, "static_object");
    const body = [...allocation.prelude];
    for (const property of node.properties) {
      const name = objectPropertyName(property);
      const value = this.compileExpression(property.value, context);
      body.push(
        ...value.prelude,
        this.runtime.staticObjectSet(
          allocation.value,
          shape.slots.get(name),
          value.value
        )
      );
    }
    return {
      prelude: body,
      value: allocation.value,
      staticObjectShape: shape,
      staticType: "object"
    };
  }

  allocateStaticShape(shape, context, hint) {
    this.runtime.ensureStaticHeap();
    const object = this.makeTemp(context, hint);
    const prelude = [
      this.ir.setVariable(
        object,
        this.runtime.sub(
          literal(0),
          this.runtime.add(
            this.runtime.listLength(this.runtime.staticHeapValues),
            literal(1)
          )
        )
      ),
      this.runtime.listAdd(this.runtime.staticHeapValues, literal(shape.id))
    ];
    for (let index = 0; index < shape.properties.length; index += 1) {
      prelude.push(this.runtime.listAdd(this.runtime.staticHeapValues, literal("")));
    }
    return {prelude, value: this.ir.variableExpression(object)};
  }

  compileTemplate(node, context) {
    const prelude = [];
    let value = literal(node.quasis[0]?.value?.cooked ?? "");
    node.expressions.forEach((expression, index) => {
      const lowered = this.compileExpression(expression, context);
      prelude.push(...lowered.prelude);
      value = this.ir.expression("operator_join", {
        STRING1: value,
        STRING2: lowered.value
      });
      const suffix = node.quasis[index + 1]?.value?.cooked ?? "";
      if (suffix) {
        value = this.ir.expression("operator_join", {
          STRING1: value,
          STRING2: literal(suffix)
        });
      }
    });
    return {prelude, value, staticType: "string"};
  }

  classDepth(info) {
    let depth = 0;
    let current = info.parent;
    while (current) {
      depth += 1;
      current = current.parent;
    }
    return depth;
  }

  ensureDispatcher(methodName, arity) {
    const key = `${methodName}:${arity}`;
    if (this.dispatchers.has(key)) return this.dispatchers.get(key);
    const returnVariable = this.ir.variable(
      `return:dispatcher:${key}`,
      `__js_dispatch_${methodName}_${arity}_ret`,
      {kind: "return", internal: true, initial: ""}
    );
    const procedure = this.ir.procedure(
      `dispatcher:${key}`,
      `__js_dispatch_${methodName}_${arity}`,
      [
        {name: "object"},
        ...Array.from({length: arity}, (_, index) => ({name: `arg${index + 1}`}))
      ],
      {generated: true, returnVariable}
    );
    const dispatcher = {methodName, arity, procedure, returnVariable};
    this.dispatchers.set(key, dispatcher);
    return dispatcher;
  }

  finalizeDispatchers() {
    for (const dispatcher of this.dispatchers.values()) {
      const matched = this.ir.variable(
        `dispatcher:${dispatcher.methodName}:${dispatcher.arity}:matched`,
        `__js_dispatch_${dispatcher.methodName}_${dispatcher.arity}_matched`,
        {kind: "control", internal: true, initial: 0}
      );
      const candidates = [...this.classes.values()]
        .filter(info => info.methods.has(dispatcher.methodName))
        .sort((a, b) => this.classDepth(b) - this.classDepth(a));
      const instanceOf = this.runtime.ensureInstanceof();
      const objectArg = this.ir.argumentExpression(dispatcher.procedure.params[0]);
      dispatcher.procedure.body = [
        this.ir.setVariable(dispatcher.returnVariable, literal("")),
        this.ir.setVariable(matched, literal(0))
      ];
      for (const info of candidates) {
        const method = info.methods.get(dispatcher.methodName);
        const branch = [
          this.ir.call(instanceOf.procedure, [objectArg, literal(info.name)]),
          this.ir.statement("control_if", {
            CONDITION: this.runtime.eq(
              this.ir.variableExpression(instanceOf.returnVariable),
              literal(1)
            ),
            SUBSTACK: [
              this.ir.call(method.procedure, [
                objectArg,
                ...dispatcher.procedure.params.slice(1).map(param => this.ir.argumentExpression(param))
              ]),
              this.ir.setVariable(
                dispatcher.returnVariable,
                this.ir.variableExpression(method.returnVariable)
              ),
              this.ir.setVariable(matched, literal(1))
            ]
          })
        ];
        dispatcher.procedure.body.push(this.ir.statement("control_if", {
          CONDITION: this.runtime.eq(this.ir.variableExpression(matched), literal(0)),
          SUBSTACK: branch
        }));
      }
      const error = this.runtime.ensureErrorState();
      dispatcher.procedure.body.push(this.ir.statement("control_if", {
        CONDITION: this.runtime.eq(this.ir.variableExpression(matched), literal(0)),
        SUBSTACK: [
          this.ir.setVariable(error.error, literal("TypeError")),
          this.ir.setVariable(error.value, literal(`method ${dispatcher.methodName} not found`))
        ]
      }));
    }
  }
}

export const compileGraphToIR = (graph, options = {}) => (
  new JavaScriptToIRCompiler(graph, options).compile()
);
