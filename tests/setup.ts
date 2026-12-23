// jsdom lacks these Chrome APIs; stub them so the overlay can call them unguarded. Tests override per instance.
globalThis.ResizeObserver ??= class {
  observe() {}
  unobserve() {}
  disconnect() {}
}
Document.prototype.elementsFromPoint ??= () => []
ShadowRoot.prototype.elementsFromPoint ??= () => []
Element.prototype.checkVisibility ??= () => true
globalThis.navigation ??= new EventTarget() as Navigation
