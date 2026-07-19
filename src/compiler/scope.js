export class Scope {
  constructor(name, parent = null, options = {}) {
    this.name = name;
    this.parent = parent;
    this.kind = options.kind ?? "block";
    this.module = options.module ?? parent?.module ?? null;
    this.bindings = new Map();
  }

  define(name, binding) {
    this.bindings.set(name, binding);
    return binding;
  }

  lookupOwn(name) {
    return this.bindings.get(name) ?? null;
  }

  lookup(name) {
    return this.lookupWithScope(name)?.binding ?? null;
  }

  lookupWithScope(name) {
    let current = this;
    while (current) {
      if (current.bindings.has(name)) {
        return {binding: current.bindings.get(name), scope: current};
      }
      current = current.parent;
    }
    return null;
  }

  child(name, kind = "block") {
    return new Scope(name, this, {kind, module: this.module});
  }
}
