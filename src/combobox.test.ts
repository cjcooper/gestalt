import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Combobox, matches, type ComboboxOptions } from "./combobox";

const profiles = [
  { value: "default", text: "default (us-east-1)" },
  { value: "prd", text: "prd (eu-west-1)" },
  { value: "sandbox" },
];

let combo: Combobox;
const make = (opts: Partial<ComboboxOptions> = {}) => {
  combo = new Combobox({ options: profiles, ...opts });
  document.body.append(combo.el);
  return combo;
};
const input = () => combo.input;
const items = () => [...combo.list.querySelectorAll<HTMLLIElement>("li")];
const texts = () => items().map((li) => li.textContent);
const active = () => combo.list.querySelector("li.active")?.textContent;
const type = (text: string) => {
  input().value = text;
  input().dispatchEvent(new Event("input"));
};
const key = (k: string) => {
  const ev = new KeyboardEvent("keydown", { key: k, cancelable: true, bubbles: true });
  input().dispatchEvent(ev);
  return ev;
};
const events = () => {
  const seen: string[] = [];
  input().addEventListener("input", () => seen.push("input"));
  input().addEventListener("change", () => seen.push("change"));
  return seen;
};

beforeEach(() => document.body.replaceChildren());
afterEach(() => combo?.close());

describe("matches", () => {
  it("needs every word, in the text or the value", () => {
    expect(matches({ value: "prd", text: "Production (eu-west-1)" }, "prod EU")).toBe(true);
    expect(matches({ value: "prd", text: "Production" }, "prd")).toBe(true);
    expect(matches({ value: "prd" }, "pr d")).toBe(true);
    expect(matches({ value: "prd", text: "Production" }, "prod us")).toBe(false);
  });
});

describe("strict", () => {
  it("shows the chosen option's text, and what blank means while blank", () => {
    make({ strict: true, blank: "Not set", placeholder: "pick one" });
    expect(input().getAttribute("role")).toBe("combobox");
    expect(input().placeholder).toBe("Not set");
    expect(combo.value).toBe("");
    combo.value = "prd";
    expect(input().value).toBe("prd (eu-west-1)");
    expect(input().placeholder).toBe("pick one");
    // A value not among the options shows as itself.
    combo.value = "gone";
    expect(input().value).toBe("gone");
    combo.blank = "Inherit: dev";
    combo.value = "";
    expect(combo.blank).toBe("Inherit: dev");
    expect(input().placeholder).toBe("Inherit: dev");
    expect(combo.options).toBe(profiles);
  });

  it("opens on a click with everything, the chosen one highlighted, and closes on another", () => {
    make({ strict: true, blank: "Not set" });
    combo.value = "prd";
    input().click();
    expect(combo.isOpen).toBe(true);
    expect(input().getAttribute("aria-expanded")).toBe("true");
    expect(texts()).toEqual(["Not set", "default (us-east-1)", "prd (eu-west-1)", "sandbox"]);
    expect(items()[0].classList.contains("blank")).toBe(true);
    expect(items().map((li) => li.getAttribute("aria-selected"))).toEqual(["false", "false", "true", "false"]);
    expect(active()).toBe("prd (eu-west-1)");
    expect(input().getAttribute("aria-activedescendant")).toBe(items()[2].id);
    input().click();
    expect(combo.isOpen).toBe(false);
    expect(input().getAttribute("aria-expanded")).toBe("false");
    expect(input().hasAttribute("aria-activedescendant")).toBe(false);
  });

  it("filters as you type, highlighting the first match for Enter", () => {
    make({ strict: true, blank: "Not set" });
    type("EU");
    const seen = events();
    expect(combo.isOpen).toBe(true);
    // The blank entry is only offered before typing.
    expect(texts()).toEqual(["prd (eu-west-1)"]);
    expect(active()).toBe("prd (eu-west-1)");
    expect(key("Enter").defaultPrevented).toBe(true);
    expect(combo.value).toBe("prd");
    expect(input().value).toBe("prd (eu-west-1)");
    expect(combo.isOpen).toBe(false);
    expect(seen).toEqual(["input", "change"]);
    // Enter with the list closed is the form's.
    expect(key("Enter").defaultPrevented).toBe(false);
  });

  it("says when nothing matches, and Enter then puts the value back", () => {
    make({ strict: true });
    combo.value = "sandbox";
    type("zzz");
    expect(texts()).toEqual(["No matches"]);
    expect(active()).toBeUndefined();
    // The message isn't an option.
    items()[0].click();
    expect(combo.isOpen).toBe(true);
    // Arrows have nothing to move through.
    expect(key("ArrowDown").defaultPrevented).toBe(true);
    expect(key("Enter").defaultPrevented).toBe(true);
    expect(combo.value).toBe("sandbox");
    expect(input().value).toBe("sandbox");
    expect(combo.isOpen).toBe(false);
  });

  it("moves through the list with the arrows, wrapping round", () => {
    make({ strict: true, blank: "Not set" });
    expect(key("ArrowDown").defaultPrevented).toBe(true);
    expect(combo.isOpen).toBe(true);
    expect(active()).toBe("Not set");
    key("ArrowUp");
    expect(active()).toBe("sandbox");
    key("ArrowDown");
    key("ArrowDown");
    expect(active()).toBe("default (us-east-1)");
    const seen = events();
    key("Tab");
    expect(combo.value).toBe("default");
    expect(seen).toEqual(["input", "change"]);
    expect(combo.isOpen).toBe(false);
  });

  it("starts from either end when nothing is highlighted", () => {
    make({ strict: true });
    combo.value = "gone";
    input().click();
    expect(active()).toBeUndefined();
    key("ArrowUp");
    expect(active()).toBe("sandbox");
    combo.close();
    input().click();
    key("ArrowDown");
    expect(active()).toBe("default (us-east-1)");
  });

  it("picks with a click, keeping focus in the field", () => {
    make({ strict: true, blank: "Not set" });
    combo.value = "prd";
    const seen = events();
    input().click();
    const down = new MouseEvent("mousedown", { bubbles: true, cancelable: true });
    items()[3].dispatchEvent(down);
    expect(down.defaultPrevented).toBe(true);
    // Still open: a click inside isn't outside.
    expect(combo.isOpen).toBe(true);
    items()[3].click();
    expect(combo.value).toBe("sandbox");
    expect(seen).toEqual(["input", "change"]);
    // Picking what's already chosen changes nothing.
    input().click();
    items()[3].click();
    expect(seen).toEqual(["input", "change"]);
    // The blank entry is the value "".
    input().click();
    items()[0].click();
    expect(combo.value).toBe("");
    expect(input().value).toBe("");
  });

  it("Escape closes the list, not the dialog, and puts back what was typed over", () => {
    make({ strict: true });
    combo.value = "prd";
    expect(key("Escape").defaultPrevented).toBe(false);
    type("sand");
    const outer = vi.fn();
    document.body.addEventListener("keydown", outer);
    expect(key("Escape").defaultPrevented).toBe(true);
    expect(outer).not.toHaveBeenCalled();
    expect(combo.isOpen).toBe(false);
    expect(input().value).toBe("prd (eu-west-1)");
    expect(combo.value).toBe("prd");
  });

  describe("leaving the field", () => {
    it("takes the highlighted match", () => {
      make({ strict: true });
      type("sand");
      input().dispatchEvent(new Event("blur"));
      expect(combo.value).toBe("sandbox");
      expect(combo.isOpen).toBe(false);
    });

    it("takes a cleared field as blank", () => {
      make({ strict: true, blank: "Not set" });
      combo.value = "prd";
      type("  ");
      const seen = events();
      input().dispatchEvent(new Event("blur"));
      expect(combo.value).toBe("");
      expect(seen).toEqual(["change"]);
      expect(input().value).toBe("");
      // Already blank: no change.
      type("");
      seen.length = 0;
      input().dispatchEvent(new Event("blur"));
      expect(seen).toEqual([]);
    });

    it("keeps the value when cleared without a blank entry", () => {
      make({ strict: true });
      combo.value = "prd";
      type("");
      input().dispatchEvent(new Event("blur"));
      expect(combo.value).toBe("prd");
      expect(input().value).toBe("prd (eu-west-1)");
    });

    it("puts the value back when nothing matched or the list was closed", () => {
      make({ strict: true });
      combo.value = "prd";
      type("zzz");
      input().dispatchEvent(new Event("blur"));
      expect(input().value).toBe("prd (eu-west-1)");
      type("sand");
      input().click();
      input().dispatchEvent(new Event("blur"));
      expect(combo.value).toBe("prd");
      expect(input().value).toBe("prd (eu-west-1)");
    });

    it("settles on a click elsewhere, even where focus stays", () => {
      make({ strict: true });
      const button = document.createElement("button");
      document.body.append(button);
      type("defa");
      button.dispatchEvent(new MouseEvent("mousedown", { bubbles: true }));
      expect(combo.value).toBe("default");
      expect(combo.isOpen).toBe(false);
      // Once closed it doesn't listen.
      type("sand");
      combo.close();
      button.dispatchEvent(new MouseEvent("mousedown", { bubbles: true }));
      expect(combo.value).toBe("default");
    });
  });

  it("refreshes an open list when its options or blank change", () => {
    make({ strict: true, blank: "Not set" });
    combo.options = [{ value: "a" }];
    expect(combo.isOpen).toBe(false);
    input().click();
    expect(texts()).toEqual(["Not set", "a"]);
    combo.options = [{ value: "b" }];
    expect(texts()).toEqual(["Not set", "b"]);
    combo.blank = "Shared: b";
    expect(texts()).toEqual(["Shared: b", "b"]);
  });
});

describe("free text", () => {
  it("is what's typed, with matching suggestions and none highlighted", () => {
    make({ placeholder: "e.g. prd" });
    expect(input().placeholder).toBe("e.g. prd");
    combo.value = "anything";
    expect(input().value).toBe("anything");
    expect(combo.value).toBe("anything");
    type("d");
    expect(texts()).toEqual(["default (us-east-1)", "prd (eu-west-1)", "sandbox"]);
    type("prd");
    expect(texts()).toEqual(["prd (eu-west-1)"]);
    expect(active()).toBeUndefined();
    // Enter keeps what was typed, and submits the form.
    expect(key("Enter").defaultPrevented).toBe(false);
    expect(combo.value).toBe("prd");
    expect(combo.isOpen).toBe(false);
  });

  it("fills in a suggestion chosen with the arrows", () => {
    make();
    const seen = events();
    type("e");
    seen.length = 0;
    key("ArrowDown");
    expect(key("Enter").defaultPrevented).toBe(true);
    expect(combo.value).toBe("default");
    // Its "input" event isn't taken as more typing.
    expect(seen).toEqual(["input"]);
    expect(combo.isOpen).toBe(false);
    type("sand");
    key("ArrowDown");
    key("Tab");
    expect(combo.value).toBe("sandbox");
  });

  it("hides the list with nothing to suggest", () => {
    make();
    type("zzz");
    expect(combo.isOpen).toBe(false);
    combo.options = [];
    input().click();
    expect(combo.isOpen).toBe(false);
    // Leaving changes nothing.
    input().dispatchEvent(new Event("blur"));
    expect(combo.value).toBe("zzz");
    // Escape with nothing open is left alone.
    expect(key("Escape").defaultPrevented).toBe(false);
  });

  it("Escape closes the list, keeping what was typed", () => {
    make();
    type("pr");
    expect(key("Escape").defaultPrevented).toBe(true);
    expect(combo.isOpen).toBe(false);
    expect(combo.value).toBe("pr");
  });
});

describe("placement", () => {
  const rect = (top: number, bottom: number) =>
    vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockReturnValue({ left: 10, width: 200, top, bottom } as DOMRect);

  it("goes under the field, at most 260px tall", () => {
    rect(100, 120);
    make();
    input().focus();
    expect(document.activeElement).toBe(input());
    input().click();
    expect(combo.list.style.left).toBe("10px");
    expect(combo.list.style.width).toBe("200px");
    expect(combo.list.style.top).toBe("122px");
    expect(combo.list.style.bottom).toBe("");
    expect(combo.list.style.maxHeight).toBe(`${Math.min(window.innerHeight - 120 - 12, 260)}px`);
  });

  it("goes above when there's more room there", () => {
    rect(window.innerHeight - 40, window.innerHeight - 20);
    make();
    combo.focus();
    input().click();
    expect(combo.list.style.top).toBe("");
    expect(combo.list.style.bottom).toBe("42px");
  });

  it("follows the field when the dialog scrolls", () => {
    const r = rect(100, 120);
    make();
    input().click();
    r.mockReturnValue({ left: 10, width: 200, top: 50, bottom: 70 } as DOMRect);
    combo.list.dispatchEvent(new Event("scroll"));
    expect(combo.list.style.top).toBe("122px");
    document.body.dispatchEvent(new Event("scroll"));
    expect(combo.list.style.top).toBe("72px");
  });

  it("scrolls the highlighted entry into view", () => {
    const scroll = vi.fn();
    HTMLElement.prototype.scrollIntoView = scroll;
    try {
      make({ strict: true });
      combo.value = "prd";
      input().click();
      expect(scroll).toHaveBeenCalledWith({ block: "nearest" });
    } finally {
      delete (HTMLElement.prototype as Partial<HTMLElement>).scrollIntoView;
    }
  });
});

it("ignores other keys", () => {
  make();
  expect(key("a").defaultPrevented).toBe(false);
  expect(key("Tab").defaultPrevented).toBe(false);
});
