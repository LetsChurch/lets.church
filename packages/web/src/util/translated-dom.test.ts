import { beforeEach, describe, expect, it } from 'vitest';

import { tolerateTranslatedDom } from './translated-dom';

// Just enough of the DOM's Node, including the errors React trips over.
class FakeNode {
  parentNode: FakeNode | null = null;
  childNodes: FakeNode[] = [];
  insertBefore(node: FakeNode, child: FakeNode | null) {
    const at = child ? this.childNodes.indexOf(child) : this.childNodes.length;
    if (at < 0) throw new Error('NotFoundError');
    this.childNodes.splice(at, 0, node);
    node.parentNode = this;
    return node;
  }
  removeChild(child: FakeNode) {
    const at = this.childNodes.indexOf(child);
    if (at < 0) throw new Error('NotFoundError');
    this.childNodes.splice(at, 1);
    child.parentNode = null;
    return child;
  }
}
class PatchedNode extends FakeNode {}
tolerateTranslatedDom(PatchedNode.prototype as unknown as Node);

describe('tolerateTranslatedDom', () => {
  let button: PatchedNode;
  let label: PatchedNode;
  let font: PatchedNode;
  const spinner = new PatchedNode();

  beforeEach(() => {
    button = new PatchedNode();
    label = new PatchedNode();
    font = new PatchedNode();
    button.insertBefore(label, null);
  });

  const translate = () => {
    button.insertBefore(font, label);
    button.removeChild(label);
  };

  it('leaves ordinary inserts and removals alone', () => {
    button.insertBefore(spinner, label);
    expect(button.childNodes).toEqual([spinner, label]);
    button.removeChild(spinner);
    expect(button.childNodes).toEqual([label]);
  });

  it('inserts at the end when the node to insert before was replaced', () => {
    translate();
    button.insertBefore(spinner, label);
    expect(button.childNodes).toEqual([font, spinner]);
  });

  it('ignores removing a node that was replaced', () => {
    translate();
    expect(button.removeChild(label)).toBe(label);
    expect(button.childNodes).toEqual([font]);
  });
});
