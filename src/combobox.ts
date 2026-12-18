// A dropdown you can type into to shorten its list. Every dropdown in the app
// is one of these, in either of two modes:
//
// - strict (a <select>): the value is always one of the options. Typing
//   filters the list; Enter, Tab or a click picks the highlighted option, and
//   leaving the field with nothing matching puts back what was chosen before.
//   An optional blank entry stands for the value "".
// - free (an <input> with suggestions): the value is whatever is typed, and
//   the list offers matching suggestions to fill it in.
//
// The <input> fires "input" as the user types and when a pick changes it, and
// strict mode also fires "change" when the chosen value changes.

export interface ComboOption {
  value: string;
  /** What the list and the field show; the value if absent. */
  text?: string;
}

export interface ComboboxOptions {
  options: ComboOption[];
  /** Only an option (or the blank entry) can be the value. */
  strict?: boolean;
  /** Strict only: what the blank entry, value "", is called. None: no blank entry. */
  blank?: string;
  placeholder?: string;
}

let nextId = 0;

/** Whether `option` matches what was typed: every word, in its text or value. */
export function matches(option: ComboOption, query: string): boolean {
  const hay = `${option.text ?? option.value} ${option.value}`.toLowerCase();
  return query
    .toLowerCase()
    .split(/\s+/)
    .every((w) => hay.includes(w));
}

export class Combobox {
  /** The element to put in the page: the field and its list. */
  readonly el: HTMLDivElement;
  /** The text field: give it the label's id and focus it. */
  readonly input: HTMLInputElement;
  readonly list: HTMLUListElement;
  readonly strict: boolean;
  private opts: ComboOption[];
  private blankText: string | undefined;
  private placeholderText: string;
  private chosen = "";
  /** The options shown, in order; null stands for the blank entry. */
  private shown: (ComboOption | null)[] = [];
  private active = -1;
  /** The user typed since the field last showed the value: filter by it. */
  private typed = false;
  private picking = false;

  constructor({ options, strict = false, blank, placeholder = "" }: ComboboxOptions) {
    this.strict = strict;
    this.opts = options;
    this.blankText = strict ? blank : undefined;
    this.placeholderText = placeholder;

    const id = `combo-${nextId++}`;
    this.input = document.createElement("input");
    Object.assign(this.input, { autocomplete: "off", spellcheck: false });
    this.input.setAttribute("role", "combobox");
    this.input.setAttribute("aria-autocomplete", "list");
    this.input.setAttribute("aria-expanded", "false");
    this.input.setAttribute("aria-controls", `${id}-list`);
    this.list = document.createElement("ul");
    this.list.id = `${id}-list`;
    this.list.className = "combo-list";
    this.list.setAttribute("role", "listbox");
    this.list.hidden = true;
    this.el = document.createElement("div");
    this.el.className = strict ? "combo strict" : "combo";
    this.el.append(this.input, this.list);

    this.input.addEventListener("input", () => {
      // Our own event, from a pick, isn't typing.
      if (this.picking) return;
      this.typed = true;
      this.open();
    });
    this.input.addEventListener("click", () => (this.isOpen ? this.close() : this.open()));
    this.input.addEventListener("keydown", (ev) => this.key(ev));
    this.input.addEventListener("blur", () => this.commit());
    // Keep focus in the field while clicking the list.
    this.list.addEventListener("mousedown", (ev) => ev.preventDefault());
    this.list.addEventListener("click", (ev) => {
      const li = (ev.target as Element).closest<HTMLLIElement>("li[data-index]");
      if (li) this.pick(Number(li.dataset.index));
    });
    this.show();
  }

  get value(): string {
    return this.strict ? this.chosen : this.input.value;
  }

  set value(v: string) {
    if (this.strict) this.chosen = v;
    else this.input.value = v;
    this.typed = false;
    this.show();
  }

  get options(): ComboOption[] {
    return this.opts;
  }

  set options(options: ComboOption[]) {
    this.opts = options;
    if (this.isOpen) this.open();
  }

  /** Strict: what the blank entry is called, also the field's placeholder while blank. */
  get blank(): string | undefined {
    return this.blankText;
  }

  set blank(text: string | undefined) {
    this.blankText = text;
    this.show();
    if (this.isOpen) this.open();
  }

  get isOpen(): boolean {
    return !this.list.hidden;
  }

  focus() {
    this.input.focus();
  }

  /** Show the list; free text with no suggestions to offer keeps it hidden. */
  open() {
    this.render();
    if (!this.strict && !this.shown.length) return this.close();
    if (!this.isOpen) {
      document.addEventListener("scroll", this.onScroll, true);
      document.addEventListener("mousedown", this.onOutside, true);
    }
    this.list.hidden = false;
    this.input.setAttribute("aria-expanded", "true");
    this.place();
  }

  close() {
    document.removeEventListener("scroll", this.onScroll, true);
    document.removeEventListener("mousedown", this.onOutside, true);
    this.list.hidden = true;
    this.input.setAttribute("aria-expanded", "false");
    this.input.removeAttribute("aria-activedescendant");
    this.active = -1;
  }

  /** The dialog scrolled under the open list: keep it with the field. */
  private onScroll = (ev: Event) => {
    if (ev.target !== this.list) this.place();
  };

  /**
   * A click outside the field and its list settles it, even where focus
   * stays put (WebKit doesn't focus a clicked button, so Import or Save would
   * otherwise read the value from before what was typed).
   */
  private onOutside = (ev: Event) => {
    if (!this.el.contains(ev.target as Node)) this.commit();
  };

  private text(o: ComboOption) {
    return o.text ?? o.value;
  }

  /** Show the value in the field, as it reads when not typing. */
  private show() {
    if (!this.strict) {
      this.input.placeholder = this.placeholderText;
      return;
    }
    const o = this.opts.find((o) => o.value === this.chosen);
    this.input.value = o ? this.text(o) : this.chosen;
    this.input.placeholder = this.chosen === "" ? (this.blankText ?? this.placeholderText) : this.placeholderText;
  }

  /** Fill the list: everything, or what matches what was typed. */
  private render() {
    const q = this.typed ? this.input.value.trim() : "";
    const hits: (ComboOption | null)[] = this.opts.filter((o) => !q || matches(o, q));
    if (this.blankText !== undefined && !q) hits.unshift(null);
    this.shown = hits;
    const items = hits.map((o, i) => {
      const li = document.createElement("li");
      li.id = `${this.list.id}-${i}`;
      li.dataset.index = String(i);
      li.dataset.value = o ? o.value : "";
      li.setAttribute("role", "option");
      li.textContent = o ? this.text(o) : this.blankText!;
      if (!o) li.classList.add("blank");
      const selected = this.strict && (o ? o.value : "") === this.chosen;
      li.setAttribute("aria-selected", String(selected));
      return li;
    });
    if (!items.length) {
      const none = document.createElement("li");
      none.className = "none";
      none.textContent = "No matches";
      items.push(none);
    }
    this.list.replaceChildren(...items);
    // Strict: typing highlights the first match, for Enter or Tab, and
    // opening highlights what's chosen. Free text highlights nothing, so
    // Enter keeps what was typed.
    if (!this.strict) this.highlight(-1);
    else if (q) this.highlight(hits.length ? 0 : -1);
    else this.highlight(hits.findIndex((o) => (o ? o.value : "") === this.chosen));
  }

  private highlight(i: number) {
    this.active = i;
    for (const li of this.list.children) li.classList.toggle("active", li.id === `${this.list.id}-${i}`);
    if (i < 0) {
      this.input.removeAttribute("aria-activedescendant");
      return;
    }
    const li = this.list.children[i] as HTMLElement;
    this.input.setAttribute("aria-activedescendant", li.id);
    li.scrollIntoView?.({ block: "nearest" });
  }

  /** Put the list under the field, or above it if there's more room there. */
  private place() {
    const r = this.input.getBoundingClientRect();
    const below = window.innerHeight - r.bottom;
    const up = below < 160 && r.top > below;
    const room = Math.max((up ? r.top : below) - 12, 80);
    Object.assign(this.list.style, {
      left: `${r.left}px`,
      width: `${r.width}px`,
      top: up ? "" : `${r.bottom + 2}px`,
      bottom: up ? `${window.innerHeight - r.top + 2}px` : "",
      maxHeight: `${Math.min(room, 260)}px`,
    });
  }

  private key(ev: KeyboardEvent) {
    const n = this.shown.length;
    switch (ev.key) {
      case "ArrowDown":
      case "ArrowUp": {
        ev.preventDefault();
        if (!this.isOpen) return this.open();
        if (!n) return;
        const step = ev.key === "ArrowDown" ? 1 : -1;
        const from = this.active < 0 ? (step > 0 ? -1 : n) : this.active;
        this.highlight((from + step + n) % n);
        return;
      }
      case "Enter":
        if (!this.isOpen) return;
        // Picking from an open list doesn't also submit the form.
        if (this.active >= 0 || this.strict) ev.preventDefault();
        if (this.active >= 0) this.pick(this.active);
        else this.commit();
        return;
      case "Escape":
        if (!this.isOpen) return;
        // Closes the list, not the dialog around it.
        ev.preventDefault();
        ev.stopPropagation();
        if (this.strict) {
          this.typed = false;
          this.show();
        }
        this.close();
        return;
      case "Tab":
        if (this.isOpen && this.active >= 0) this.pick(this.active);
        return;
    }
  }

  /** Take the shown option at `i` as the value. */
  private pick(i: number) {
    const o = this.shown[i];
    const v = o ? o.value : "";
    const changed = v !== this.value;
    if (this.strict) this.chosen = v;
    else this.input.value = v;
    this.typed = false;
    this.show();
    this.close();
    if (changed) {
      this.picking = true;
      this.input.dispatchEvent(new Event("input"));
      this.picking = false;
      if (this.strict) this.input.dispatchEvent(new Event("change"));
    }
  }

  /**
   * Leaving the field. Strict: what was typed becomes the highlighted match,
   * the blank entry if cleared, or else the value from before.
   */
  private commit() {
    if (this.strict && this.typed) {
      if (this.input.value.trim() === "" && this.blankText !== undefined) {
        const changed = this.chosen !== "";
        this.chosen = "";
        if (changed) this.input.dispatchEvent(new Event("change"));
      } else if (this.isOpen && this.active >= 0) {
        return this.pick(this.active);
      }
      this.typed = false;
      this.show();
    }
    this.typed = false;
    this.close();
  }
}
