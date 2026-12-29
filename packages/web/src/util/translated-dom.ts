/**
 * Keep React working on a page the browser has translated.
 *
 * Chrome's translator (and extensions like it) replaces text nodes with <font>
 * elements. React still holds the original nodes, so the next time it inserts
 * something before one of them, or removes one, the DOM throws NotFoundError
 * and the whole page is replaced by the error screen. Pressing Submit on a
 * translated form was enough: the button puts its spinner before its label.
 *
 * Here a node that has already been moved away is treated as gone: an insert
 * goes at the end of the parent instead, and a removal does nothing. At worst
 * something shows slightly out of place, or old text stays, on a translated
 * page. Call once, before hydrating.
 * https://github.com/facebook/react/issues/11538
 */
export function tolerateTranslatedDom(nodePrototype: Node) {
  const { insertBefore, removeChild } = nodePrototype;

  nodePrototype.insertBefore = function <T extends Node>(
    this: Node,
    node: T,
    child: Node | null,
  ): T {
    const before = child && child.parentNode !== this ? null : child;
    return insertBefore.call(this, node, before) as T;
  };

  nodePrototype.removeChild = function <T extends Node>(
    this: Node,
    child: T,
  ): T {
    if (child.parentNode !== this) return child;
    return removeChild.call(this, child) as T;
  };
}
