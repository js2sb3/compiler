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
  SQRT1_2: 0.7071067811865475
};

const BINARY_OPS = {
  "-": ["operator_subtract", "NUM1", "NUM2"],
  "*": ["operator_multiply", "NUM1", "NUM2"],
  "/": ["operator_divide", "NUM1", "NUM2"],
  "%": ["operator_mod", "NUM1", "NUM2"],
  ">": ["operator_gt", "OPERAND1", "OPERAND2"],
  "<": ["operator_lt", "OPERAND1", "OPERAND2"],
  "==": ["operator_equals", "OPERAND1", "OPERAND2"],
  "===": ["operator_equals", "OPERAND1", "OPERAND2"]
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

const staticExpressionType = node => {
  if (!node) return null;
  if (node.type === "Literal") return typeof node.value;
  if (node.type === "TemplateLiteral") return "string";
  if (node.type === "ArrayExpression") return "array";
  if (node.type === "ObjectExpression" || node.type === "NewExpression") return "object";
  return null;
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
    this.compileFunctionJobs();
    this.compileClassJobs();

    const topLevelBody = [];
    if (this.classes.size) topLevelBody.push(...this.emitClassTableInitialization());
    for (const moduleRecord of this.graph.modules) {
      this.currentModule = moduleRecord;
      const scope = this.moduleScopes.get(moduleRecord);
      const context = this.makeContext(scope, {module: moduleRecord});
      topLevelBody.push(...this.compileModuleBody(moduleRecord, context));
    }
    this.finalizeDispatchers();
    this.ir.eventScript(topLevelBody);
    this.ir.classes = [...this.classes.values()].map(info => ({
      name: info.name,
      parent: info.parent?.name ?? "",
      methods: [...info.methods.keys()]
    }));
    this.ir.meta.modules = this.graph.modules.map(module => module.path);
    this.diagnostics.throwIfErrors();
    return {ir: this.ir, diagnostics: this.diagnostics.items};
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
    const binding = {type: "function", name, procedure, returnVariable, node, module: moduleRecord};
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
      fields: []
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
        static: element.static,
        constructor: isConstructor
      };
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

  makeContext(scope, extra = {}) {
    return {
      scope,
      module: extra.module ?? scope.module,
      functionBinding: extra.functionBinding ?? null,
      currentClass: extra.currentClass ?? null,
      currentMethod: extra.currentMethod ?? null,
      loopControl: extra.loopControl ?? null,
      withObject: extra.withObject ?? null
    };
  }

  contextWith(context, changes) {
    return {...context, ...changes};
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
      returnVariable: method.returnVariable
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
        const setHelper = this.runtime.ensureObjectSet();
        body.push(
          ...lowered.prelude,
          this.ir.call(setHelper.procedure, [
            this.ir.variableExpression(thisBinding.variable),
            literal(key),
            lowered.value
          ])
        );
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
            this.nodeBindings.set(declaration, existing);
            continue;
          }
          const binding = this.defineVariable(
            declarationScope,
            declaration.id.name,
            node.kind,
            `${context.module.id}:${declarationScope.name}:${declaration.id.name}:${this.scopeCounter++}`
          );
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
          binding.staticType = staticExpressionType(declaration.init) ?? binding.staticType;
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
              CONDITION: test.value,
              SUBSTACK: consequent,
              SUBSTACK2: alternate
            })
            : this.ir.statement("control_if", {
              CONDITION: test.value,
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
        this.diagnostics.warn("do...while は要求どおり生成せず、本体を一度だけ実行します", node, context.module.path);
        return this.compileStatement(node.body, context);
      case "BreakStatement":
        if (!context.loopControl) {
          this.diagnostics.error("break の対象ループがありません", node, context.module.path);
          return [];
        }
        return [
          ...(context.loopControl.breakVariable
            ? [this.ir.setVariable(context.loopControl.breakVariable, literal(1))]
            : []),
          this.ir.statement("control_stop", {}, {STOP_OPTION: "this script"})
        ];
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
    if (!lowered.prelude.length) {
      return {before: [], condition: lowered.value, refresh: []};
    }
    const temp = this.makeTemp(context, "loop_condition");
    return {
      before: [...lowered.prelude, this.ir.setVariable(temp, lowered.value)],
      condition: this.ir.variableExpression(temp),
      refresh: [...lowered.prelude, this.ir.setVariable(temp, lowered.value)]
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
    let defaultBody = [];
    const cases = [];
    for (const switchCase of node.cases) {
      const consequent = [];
      for (const statement of switchCase.consequent) {
        if (statement.type === "BreakStatement") break;
        consequent.push(...this.compileStatement(statement, context));
      }
      if (switchCase.test === null) {
        defaultBody = consequent;
      } else {
        const test = this.compileExpression(switchCase.test, context);
        cases.push({test, consequent});
      }
    }
    let chain = defaultBody;
    for (let index = cases.length - 1; index >= 0; index -= 1) {
      const current = cases[index];
      chain = [
        ...current.test.prelude,
        this.ir.statement("control_if_else", {
          CONDITION: this.runtime.eq(this.ir.variableExpression(value), current.test.value),
          SUBSTACK: current.consequent,
          SUBSTACK2: chain
        })
      ];
    }
    return [
      ...discriminant.prelude,
      this.ir.setVariable(value, discriminant.value),
      ...chain
    ];
  }

  compileTry(node, context) {
    if (node.finalizer) {
      this.diagnostics.warn("finally は要求どおり生成しません", node.finalizer, context.module.path);
    }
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
          )
        };
      case "Identifier":
        return this.compileIdentifier(node, context);
      case "ThisExpression": {
        const binding = context.scope.lookup("this");
        if (!binding?.variable) {
          this.diagnostics.error("this は class method 内でのみ使用できます", node, context.module.path);
          return {prelude: [], value: literal("")};
        }
        return {prelude: [], value: this.ir.variableExpression(binding.variable)};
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
        return this.compileExpression(node.argument, context);
      case "ChainExpression":
        return this.compileExpression(node.expression, context);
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

  compileIdentifier(node, context) {
    if (node.name === "undefined" || node.name === "NaN") {
      return {prelude: [], value: literal("")};
    }
    if (node.name === "Infinity") {
      return {
        prelude: [],
        value: this.runtime.div(literal(1), literal(0))
      };
    }
    const binding = this.resolveIdentifier(node.name, context, node);
    if (!binding) return {prelude: [], value: literal("")};
    if (binding.type === "variable") {
      return {prelude: [], value: this.ir.variableExpression(binding.variable)};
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
      right: right.value
    };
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
      const call = this.callRuntime(
        this.runtime.ensureInstanceof(),
        [object.value, literal(binding.classInfo.name)],
        context,
        "instanceof"
      );
      return {prelude: [...object.prelude, ...call.prelude], value: call.value};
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
        value: this.runtime.not(this.runtime.eq(get.value, literal("")))
      };
    }
    const pair = this.lowerPair(node.left, node.right, context);
    if (node.operator === "+") {
      const concatenate = (
        (node.left.type === "Literal" && typeof node.left.value === "string") ||
        (node.right.type === "Literal" && typeof node.right.value === "string") ||
        node.left.type === "TemplateLiteral" ||
        node.right.type === "TemplateLiteral"
      );
      return {
        prelude: pair.prelude,
        value: concatenate
          ? this.ir.expression("operator_join", {STRING1: pair.left, STRING2: pair.right})
          : this.runtime.add(pair.left, pair.right)
      };
    }
    if (node.operator === "**") {
      return {
        prelude: pair.prelude,
        value: this.runtime.math(
          "e ^",
          this.runtime.mul(this.runtime.math("ln", pair.left), pair.right)
        )
      };
    }
    if (node.operator === "<=") {
      return {
        prelude: pair.prelude,
        value: this.runtime.not(this.runtime.gt(pair.left, pair.right))
      };
    }
    if (node.operator === ">=") {
      return {
        prelude: pair.prelude,
        value: this.runtime.not(this.runtime.lt(pair.left, pair.right))
      };
    }
    if (node.operator === "!=" || node.operator === "!==") {
      return {
        prelude: pair.prelude,
        value: this.runtime.not(this.runtime.eq(pair.left, pair.right))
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
      })
    };
  }

  compileLogical(node, context) {
    const left = this.compileExpression(node.left, context);
    const right = this.compileExpression(node.right, context);
    const opcode = node.operator === "&&" ? "operator_and" : "operator_or";
    if (!right.prelude.length) {
      return {
        prelude: [...left.prelude],
        value: this.ir.expression(opcode, {
          OPERAND1: left.value,
          OPERAND2: right.value
        })
      };
    }
    const temp = this.makeTemp(context, "logical");
    const branch = node.operator === "&&"
      ? this.ir.statement("control_if_else", {
        CONDITION: left.value,
        SUBSTACK: [...right.prelude, this.ir.setVariable(temp, right.value)],
        SUBSTACK2: [this.ir.setVariable(temp, booleanLiteral(false))]
      })
      : this.ir.statement("control_if_else", {
        CONDITION: left.value,
        SUBSTACK: [this.ir.setVariable(temp, booleanLiteral(true))],
        SUBSTACK2: [...right.prelude, this.ir.setVariable(temp, right.value)]
      });
    return {
      prelude: [...left.prelude, branch],
      value: this.ir.variableExpression(temp)
    };
  }

  compileUnary(node, context) {
    if (node.operator === "delete") {
      if (node.argument.type !== "MemberExpression") {
        return {prelude: [], value: booleanLiteral(true)};
      }
      const target = this.compileMemberParts(node.argument, context);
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
        return {prelude: argument.prelude, value: this.runtime.not(argument.value)};
      case "-":
        return {prelude: argument.prelude, value: this.runtime.sub(literal(0), argument.value)};
      case "+":
        return {prelude: argument.prelude, value: this.runtime.add(literal(0), argument.value)};
      case "void":
        return {prelude: argument.prelude, value: literal("")};
      case "typeof": {
        let type = "number";
        if (node.argument.type === "Literal") type = typeof node.argument.value;
        else {
          const binding = node.argument.type === "Identifier"
            ? context.scope.lookup(node.argument.name)
            : null;
          if (binding?.type === "function") type = "function";
          else if (binding?.type === "class") type = "function";
          else if (!binding) type = "undefined";
        }
        return {prelude: argument.prelude, value: literal(type)};
      }
      case "~":
        this.diagnostics.error("bitwise NOT は未対応です", node, context.module.path);
        return {prelude: argument.prelude, value: literal(0)};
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
      const get = this.callRuntime(
        this.runtime.ensureObjectGet(),
        [target.object, target.property],
        context,
        "update_get"
      );
      const old = this.makeTemp(context, "update_old");
      const next = this.runtime.add(get.value, literal(delta));
      const set = this.runtime.ensureObjectSet();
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
        const right = this.compileExpression(node.right, context);
        const value = node.operator === "="
          ? right.value
          : this.combineAssignment(
            assignmentOperator(node.operator),
            this.ir.variableExpression(binding.variable),
            right.value,
            node,
            context
          );
        return {
          prelude: [...right.prelude, this.ir.setVariable(binding.variable, value)],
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
        const get = this.callRuntime(
          this.runtime.ensureObjectGet(),
          [target.object, target.property],
          context,
          "assign_get"
        );
        current = get.value;
        getPrelude = get.prelude;
      }
      const right = this.compileExpression(node.right, context);
      const value = node.operator === "="
        ? right.value
        : this.combineAssignment(
          assignmentOperator(node.operator),
          current,
          right.value,
          node,
          context
        );
      const temp = this.makeTemp(context, "assigned_value");
      const setHelper = this.runtime.ensureObjectSet();
      return {
        prelude: [
          ...target.prelude,
          ...getPrelude,
          ...right.prelude,
          this.ir.setVariable(temp, value),
          this.ir.call(setHelper.procedure, [
            target.object,
            target.property,
            this.ir.variableExpression(temp)
          ])
        ],
        value: this.ir.variableExpression(temp)
      };
    }
    this.diagnostics.error("代入の左辺が未対応です", node.left, context.module.path);
    return this.compileExpression(node.right, context);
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

  combineAssignment(operator, left, right, node, context) {
    const fake = {
      type: "BinaryExpression",
      operator,
      left: {type: "Literal", value: 0},
      right: {type: "Literal", value: 0},
      loc: node.loc
    };
    if (operator === "+") return this.runtime.add(left, right);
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
          CONDITION: test.value,
          SUBSTACK: [...consequent.prelude, this.ir.setVariable(temp, consequent.value)],
          SUBSTACK2: [...alternate.prelude, this.ir.setVariable(temp, alternate.value)]
        })
      ],
      value: this.ir.variableExpression(temp)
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
      const binding = this.resolveIdentifier(name, context, node.callee);
      if (binding?.type === "function") {
        const args = this.lowerArguments(node.arguments, context);
        const call = this.callProcedure(
          binding.procedure,
          binding.returnVariable,
          args.values,
          context,
          name
        );
        return {prelude: [...args.prelude, ...call.prelude], value: call.value};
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
        return {prelude: [...args.prelude, ...call.prelude], value: call.value};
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
    if (memberName === "charAt") {
      const object = this.compileExpression(node.callee.object, context);
      const index = this.lowerArguments(node.arguments, context);
      return {
        prelude: [...object.prelude, ...index.prelude],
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
            this.runtime.add(this.runtime.mul(a, a), this.runtime.mul(b, b))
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
    const allocation = this.callRuntime(
      this.runtime.ensureObjectNew(),
      [literal(binding.classInfo.name)],
      context,
      `new_${binding.classInfo.name}`
    );
    const object = this.makeTemp(context, `new_${binding.classInfo.name}_object`);
    const constructor = binding.classInfo.methods.get("constructor");
    return {
      prelude: [
        ...args.prelude,
        ...allocation.prelude,
        this.ir.setVariable(object, allocation.value),
        this.ir.call(constructor.procedure, [
          this.ir.variableExpression(object),
          ...args.values
        ])
      ],
      value: this.ir.variableExpression(object)
    };
  }

  compileMemberParts(node, context) {
    const object = this.compileExpression(node.object, context);
    const property = node.computed
      ? this.compileExpression(node.property, context)
      : {prelude: [], value: literal(node.property.name)};
    return {
      prelude: [...object.prelude, ...property.prelude],
      object: object.value,
      property: property.value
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
        value: this.ir.expression("operator_length", {STRING: object.value})
      };
    }
    const objectBinding = node.object.type === "Identifier"
      ? context.scope.lookup(node.object.name)
      : null;
    const knownString = (
      node.object.type === "Literal" && typeof node.object.value === "string"
    ) || node.object.type === "TemplateLiteral" || objectBinding?.staticType === "string";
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

  compileArray(node, context) {
    const allocation = this.callRuntime(
      this.runtime.ensureObjectNew(),
      [literal("Array")],
      context,
      "new_array"
    );
    const object = this.makeTemp(context, "array");
    const body = [
      ...allocation.prelude,
      this.ir.setVariable(object, allocation.value)
    ];
    const setHelper = this.runtime.ensureObjectSet();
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
      body.push(
        ...lowered.prelude,
        this.ir.call(setHelper.procedure, [
          this.ir.variableExpression(object),
          literal(length),
          lowered.value
        ])
      );
      length += 1;
    }
    body.push(this.ir.call(setHelper.procedure, [
      this.ir.variableExpression(object),
      literal("length"),
      literal(length)
    ]));
    return {prelude: body, value: this.ir.variableExpression(object)};
  }

  compileObject(node, context) {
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
    return {prelude, value};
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
