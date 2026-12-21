import { describe, expect, it } from "vitest";
import { mountShadow } from "../src/index.js";
import { FakeDocument } from "./dom-fixture.js";

describe("Bridge SDK — mountShadow", () => {
  it("mounts idempotently without duplicating hosts, isolates styles inside Shadow DOM, and cleans up on unmount", () => {
    const doc = new FakeDocument();
    const header = doc.createElement("header");
    const existingBtn = doc.createElement("button");
    header.appendChild(existingBtn);
    doc.body.appendChild(header);

    const first = mountShadow({
      id: "github-launcher:controls",
      target: header as unknown as Element,
      position: "append",
      styles: ".btn { color: green; }",
    });

    const childNode = doc.createElement("span");
    childNode.textContent = "Open in Zed";
    first.root.appendChild(childNode as unknown as Node);

    // Calling mountShadow again with the same id returns the exact same host/shadow/root and updates styles
    const second = mountShadow({
      id: "github-launcher:controls",
      target: header as unknown as Element,
      position: "append",
      styles: ".btn { color: blue; }",
    });

    expect(second.host).toBe(first.host);
    expect(second.shadow).toBe(first.shadow);
    expect(second.root).toBe(first.root);
    expect(doc.querySelectorAll("[data-websmith-shadow-id]")).toHaveLength(1);

    // Style lives inside the shadow root and is isolated from document queries
    expect(doc.querySelectorAll("style")).toHaveLength(0);
    const shadowStyles = second.shadow.querySelectorAll("style");
    expect(shadowStyles).toHaveLength(1);
    expect(shadowStyles[0]?.textContent).toBe(".btn { color: blue; }");

    // Existing child inside shadow root was preserved
    expect(second.root.children).toHaveLength(1);

    // Unmount removes host cleanly and is idempotent
    second.unmount();
    second.unmount();
    expect(doc.querySelectorAll("[data-websmith-shadow-id]")).toHaveLength(0);
  });

  it("supports prepend, before, after positions and repositions an existing mount cleanly", () => {
    const doc = new FakeDocument();
    const container = doc.createElement("div");
    const anchor = doc.createElement("section");
    const trailing = doc.createElement("footer");
    container.append(anchor, trailing);
    doc.body.appendChild(container);

    const mountedBefore = mountShadow({
      id: "positioned-widget",
      target: anchor as unknown as Element,
      position: "before",
    });
    expect(container.children[0]).toBe(mountedBefore.host);
    expect(container.children[1]).toBe(anchor);

    const movedAfter = mountShadow({
      id: "positioned-widget",
      target: anchor as unknown as Element,
      position: "after",
    });
    expect(movedAfter.host).toBe(mountedBefore.host);
    expect(container.children[0]).toBe(anchor);
    expect(container.children[1]).toBe(movedAfter.host);
    expect(container.children[2]).toBe(trailing);

    const movedPrepend = mountShadow({
      id: "positioned-widget",
      target: anchor as unknown as Element,
      position: "prepend",
    });
    expect(movedPrepend.host).toBe(mountedBefore.host);
    expect(anchor.children[0]).toBe(movedPrepend.host);
    expect(doc.querySelectorAll("[data-websmith-shadow-id]")).toHaveLength(1);
  });
});
