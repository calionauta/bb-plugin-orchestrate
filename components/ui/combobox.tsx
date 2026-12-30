import * as React from "react";
import * as PopoverPrimitive from "@radix-ui/react-popover";

import { cn } from "@/lib/utils";
import { filterProjectsByName, highlightNameParts } from "@/lib/project-search";
import { usePortalScopeProps } from "@/lib/portal-scope";
import { isImeComposing } from "@/lib/ime-keyboard";
import { Icon } from "@/components/ui/icon";
import {
  COARSE_POINTER_CHECK_SLOT_CLASS,
  COARSE_POINTER_COMPACT_ICON_SIZE_CLASS,
  COARSE_POINTER_INPUT_HEIGHT_CLASS,
  COARSE_POINTER_TEXT_BASE_CLASS,
} from "./coarse-pointer-sizing.js";
import {
  COMPACT_SHEET_CONTENT_STYLE,
  ResponsiveDrawerShell,
} from "./responsive-overlay.js";
import { useIsCompactViewport } from "./hooks/use-compact-viewport.js";
import { CONTROL_HOVER_TRANSITION } from "./motion.js";

const QUERY_DEBOUNCE_MS = 120;

// Splits repo-style names on separators, keeping the separator with the preceding segment.
function nameSegments(name: string): string[] {
  const segments = name.match(/[^-_.]+[-_.]*/g);
  return segments !== null && segments.length > 0 ? segments : [name];
}

export type ComboboxOption = {
  id: string;
  name: string;
  icon?: string;
  pinned?: boolean;
};

type ComboboxProps = {
  value: string;
  onValueChange: (value: string) => void;
  options: readonly ComboboxOption[];
  placeholder: string;
  triggerLabel: string;
  triggerClassName?: string;
  searchLabel: string;
  searchPlaceholder: string;
  listLabel: string;
};

const FOCUSABLE_SELECTOR = [
  "a[href]",
  "button:not([disabled])",
  "input:not([disabled])",
  "select:not([disabled])",
  "textarea:not([disabled])",
  '[tabindex]:not([tabindex="-1"])',
].join(",");

function focusAdjacentOutsidePortal(anchor: HTMLElement, backwards: boolean): boolean {
  const focusables = Array.from(
    anchor.ownerDocument.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR),
  ).filter(
    (element) =>
      element.closest("[data-bb-portaled-overlay]") === null &&
      element.getAttribute("aria-hidden") !== "true" &&
      element.tabIndex >= 0 &&
      element.getClientRects().length > 0,
  );
  const index = focusables.indexOf(anchor);
  const next = index < 0 ? undefined : focusables[index + (backwards ? -1 : 1)];
  if (next === undefined) return false;
  next.focus();
  return true;
}

export function Combobox({
  value,
  onValueChange,
  options,
  placeholder,
  triggerLabel,
  triggerClassName,
  searchLabel,
  searchPlaceholder,
  listLabel,
}: ComboboxProps) {
  const isCompactViewport = useIsCompactViewport();
  const [open, setOpen] = React.useState(false);
  const [query, setQuery] = React.useState("");
  const [settledQuery, setSettledQuery] = React.useState("");
  const queryRef = React.useRef("");
  const debounceTimerRef = React.useRef<number | null>(null);
  // Debounce the in-memory filter (trailing edge) so fast typing re-renders once, and flush the
  // pending query before keyboard actions so Enter/arrows act on the current query's list.
  // Pinned options (All projects) stay reachable only while the query is empty.
  const filtered = React.useMemo(
    () =>
      settledQuery.trim() === ""
        ? options
        : filterProjectsByName(
            options.filter((option) => option.pinned !== true),
            settledQuery,
          ),
    [options, settledQuery],
  );
  const searchableCount = React.useMemo(
    () => options.filter((option) => option.pinned !== true).length,
    [options],
  );
  const [activeIndex, setActiveIndex] = React.useState(0);
  const resolvedIndex = filtered[activeIndex] === undefined ? 0 : activeIndex;
  const inputRef = React.useRef<HTMLInputElement>(null);
  const listRef = React.useRef<HTMLDivElement>(null);
  const triggerRef = React.useRef<HTMLButtonElement>(null);
  const skipRestoreFocus = React.useRef(false);
  const scopeProps = usePortalScopeProps();
  const listboxId = React.useId();
  const selected = options.find((option) => option.id === value);
  const activeId =
    filtered[resolvedIndex] === undefined ? undefined : `${listboxId}-option-${resolvedIndex}`;

  const cancelDebounce = React.useCallback(() => {
    if (debounceTimerRef.current !== null) {
      window.clearTimeout(debounceTimerRef.current);
      debounceTimerRef.current = null;
    }
  }, []);

  React.useEffect(() => cancelDebounce, [cancelDebounce]);

  const resetQuery = () => {
    cancelDebounce();
    queryRef.current = "";
    setQuery("");
    setSettledQuery("");
  };

  const updateQuery = (next: string) => {
    queryRef.current = next;
    setQuery(next);
    setActiveIndex(0);
    cancelDebounce();
    debounceTimerRef.current = window.setTimeout(() => {
      debounceTimerRef.current = null;
      setSettledQuery(queryRef.current);
    }, QUERY_DEBOUNCE_MS);
  };

  const settleBeforeAction = (): readonly ComboboxOption[] => {
    if (queryRef.current === settledQuery) return filtered;
    cancelDebounce();
    const next = queryRef.current;
    setSettledQuery(next);
    return next.trim() === ""
      ? options
      : filterProjectsByName(
          options.filter((option) => option.pinned !== true),
          next,
        );
  };

  const close = () => {
    setOpen(false);
    resetQuery();
  };

  const commit = (next: string) => {
    if (next !== value) onValueChange(next);
    close();
  };

  const handleOpenChange = (next: boolean) => {
    if (!next) {
      close();
      return;
    }
    const index = options.findIndex((option) => option.id === value);
    setActiveIndex(index >= 0 ? index : 0);
    skipRestoreFocus.current = false;
    resetQuery();
    setOpen(true);
  };

  const moveActive = (delta: number) => {
    const pending = queryRef.current !== settledQuery;
    const current = settleBeforeAction();
    if (current.length === 0) return;
    const index = pending || current[activeIndex] === undefined ? 0 : activeIndex;
    setActiveIndex((index + delta + current.length) % current.length);
  };

  const onInputKeyDown = (event: React.KeyboardEvent<HTMLInputElement>) => {
    if (isImeComposing(event)) return;
    if (event.key === "ArrowDown") {
      event.preventDefault();
      moveActive(1);
    } else if (event.key === "ArrowUp") {
      event.preventDefault();
      moveActive(-1);
    } else if (event.key === "Enter") {
      const pending = queryRef.current !== settledQuery;
      const current = settleBeforeAction();
      const option = pending
        ? current[0]
        : current[activeIndex] === undefined
          ? current[0]
          : current[activeIndex];
      if (option === undefined) return;
      event.preventDefault();
      if (pending) setActiveIndex(0);
      commit(option.id);
    } else if (event.key === "Tab" && !isCompactViewport) {
      const trigger = triggerRef.current;
      if (trigger === null) return;
      event.preventDefault();
      skipRestoreFocus.current = focusAdjacentOutsidePortal(trigger, event.shiftKey);
      close();
    }
  };

  const scrollActiveIntoView = React.useCallback(() => {
    listRef.current
      ?.querySelector<HTMLElement>('[data-active="true"]')
      ?.scrollIntoView({ block: "nearest" });
  }, []);

  React.useEffect(() => {
    if (!open) return;
    scrollActiveIntoView();
  }, [open, resolvedIndex, filtered, scrollActiveIntoView]);

  // Compact drawer children mount asynchronously (ResponsiveDrawerShell realization), so retry
  // focus until the input exists, and scroll again when the listbox ref attaches.
  React.useEffect(() => {
    if (!open || !isCompactViewport) return;
    let frame = window.requestAnimationFrame(function focusInput() {
      if (inputRef.current !== null) {
        inputRef.current.focus({ preventScroll: true });
        return;
      }
      frame = window.requestAnimationFrame(focusInput);
    });
    return () => window.cancelAnimationFrame(frame);
  }, [open, isCompactViewport]);

  const setListRef = React.useCallback(
    (node: HTMLDivElement | null) => {
      listRef.current = node;
      if (node !== null) {
        window.requestAnimationFrame(scrollActiveIntoView);
      }
    },
    [scrollActiveIntoView],
  );

  const countLabel =
    settledQuery.trim() === ""
      ? ""
      : filtered.length === 0
        ? "No matches"
        : `${filtered.length} of ${searchableCount} shown`;
  const triggerName = selected?.name ?? placeholder;
  const triggerSegments = selected === undefined ? [] : nameSegments(selected.name);
  const triggerTail = triggerSegments.at(-1) ?? "";
  const triggerPrefix = triggerSegments.slice(0, -1).join("");

  const trigger = (
    <button
      ref={triggerRef}
      type="button"
      title={selected?.name}
      aria-label={`${triggerLabel}: ${triggerName}`}
      aria-haspopup="listbox"
      aria-expanded={open}
      className={cn(
        `flex h-8 w-full items-center justify-between gap-1.5 whitespace-nowrap rounded-lg border border-input bg-transparent px-2.5 text-xs ${CONTROL_HOVER_TRANSITION} hover:bg-state-hover focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring data-[state=open]:bg-state-active data-[state=open]:text-foreground`,
        triggerClassName,
      )}
      {...(isCompactViewport
        ? {
            onClick: () => {
              handleOpenChange(!open);
            },
          }
        : {})}
    >
      <span className="flex min-w-0 flex-1 items-center gap-1.5">
        {selected?.icon ? (
          <Icon
            name={selected.icon}
            aria-hidden
            className="size-3.5 shrink-0 text-muted-foreground"
          />
        ) : null}
        {selected === undefined ? (
          <span className="min-w-0 flex-1 truncate text-muted-foreground">{triggerName}</span>
        ) : (
          <span className="flex min-w-0 flex-1 items-baseline overflow-hidden">
            {triggerPrefix !== "" ? (
              <span className="min-w-0 shrink truncate text-muted-foreground">
                {triggerPrefix}
              </span>
            ) : null}
            <span className="min-w-0 max-w-[65%] shrink-0 truncate font-semibold text-foreground">
              {triggerTail}
            </span>
          </span>
        )}
      </span>
      <Icon name="ChevronDown" aria-hidden className="size-3.5 shrink-0 opacity-60" />
    </button>
  );

  const panel = (
    <>
      <div
        className={cn(
          "flex items-center gap-1.5 rounded-md border border-input bg-transparent px-2 focus-within:ring-1 focus-within:ring-ring",
          COARSE_POINTER_INPUT_HEIGHT_CLASS,
        )}
      >
        <Icon
          name="Search"
          aria-hidden
          className={cn("shrink-0 text-muted-foreground", COARSE_POINTER_COMPACT_ICON_SIZE_CLASS)}
        />
        <input
          ref={inputRef}
          type="text"
          role="combobox"
          aria-label={searchLabel}
          aria-expanded={open}
          aria-controls={listboxId}
          aria-autocomplete="list"
          aria-activedescendant={activeId}
          autoComplete="off"
          spellCheck={false}
          placeholder={searchPlaceholder}
          value={query}
          onChange={(event) => updateQuery(event.target.value)}
          onKeyDown={onInputKeyDown}
          className={cn(
            "h-full min-w-0 flex-1 bg-transparent outline-none placeholder:text-muted-foreground",
            COARSE_POINTER_TEXT_BASE_CLASS,
          )}
        />
      </div>
      {filtered.length === 0 ? (
        <p className="px-2 py-3 text-xs text-muted-foreground">
          No matches for “{settledQuery.trim()}”
        </p>
      ) : null}
      <div
        ref={setListRef}
        id={listboxId}
        role="listbox"
        aria-label={listLabel}
        className="mt-1 max-h-80 overflow-y-auto max-md:min-h-0 max-md:max-h-none max-md:flex-1"
      >
        {filtered.map((option, index) => {
          const isActive = index === resolvedIndex;
          const isSelected = option.id === value;
          return (
            <div
              key={option.id}
              id={`${listboxId}-option-${index}`}
              role="option"
              aria-selected={isSelected}
              data-active={isActive ? "true" : undefined}
              className={cn(
                "flex cursor-pointer select-none items-start gap-1.5 rounded-md px-2 py-1.5 text-xs outline-none max-md:pointer-coarse:py-2.5 max-md:pointer-coarse:text-sm",
                isActive ? "bg-state-hover text-foreground" : "text-muted-foreground",
              )}
              onMouseDown={(event) => event.preventDefault()}
              onMouseEnter={() => setActiveIndex(index)}
              onClick={() => {
                if (queryRef.current !== settledQuery) {
                  const current = settleBeforeAction();
                  if (!current.some((item) => item.id === option.id)) return;
                }
                commit(option.id);
              }}
            >
              {option.icon ? (
                <Icon
                  name={option.icon}
                  aria-hidden
                  className={cn(
                    "mt-0.5 shrink-0 opacity-70",
                    COARSE_POINTER_COMPACT_ICON_SIZE_CLASS,
                  )}
                />
              ) : null}
              <span className="min-w-0 flex-1 whitespace-normal break-words leading-snug">
                {nameSegments(option.name).map((segment, segmentIndex, segments) => (
                  <span
                    key={segmentIndex}
                    className={cn(
                      "inline-block",
                      segmentIndex === segments.length - 1
                        ? "font-semibold text-foreground"
                        : "text-muted-foreground",
                    )}
                  >
                    {highlightNameParts(segment, query).map((part, partIndex) =>
                      part.match ? (
                        <span
                          key={partIndex}
                          className="rounded-sm bg-primary/10 px-0.5 font-semibold text-primary"
                        >
                          {part.text}
                        </span>
                      ) : (
                        <React.Fragment key={partIndex}>{part.text}</React.Fragment>
                      ),
                    )}
                  </span>
                ))}
              </span>
              {isSelected ? (
                <Icon
                  name="Check"
                  aria-hidden
                  className={cn("mt-0.5 shrink-0", COARSE_POINTER_CHECK_SLOT_CLASS)}
                />
              ) : null}
            </div>
          );
        })}
      </div>
      <span role="status" aria-live="polite" className="sr-only">
        {countLabel}
      </span>
    </>
  );

  if (isCompactViewport) {
    return (
      <>
        {trigger}
        <ResponsiveDrawerShell
          open={open}
          onOpenChange={handleOpenChange}
          srLabel={triggerLabel}
          contentClassName="min-h-0"
        >
          <div
            className="flex min-h-0 flex-1 flex-col overflow-hidden px-2 pt-1 pb-3"
            style={COMPACT_SHEET_CONTENT_STYLE}
          >
            {panel}
          </div>
        </ResponsiveDrawerShell>
      </>
    );
  }

  return (
    <PopoverPrimitive.Root open={open} onOpenChange={handleOpenChange}>
      <PopoverPrimitive.Trigger asChild>{trigger}</PopoverPrimitive.Trigger>
      <PopoverPrimitive.Portal>
        <PopoverPrimitive.Content
          {...scopeProps}
          align="end"
          sideOffset={4}
          collisionPadding={8}
          className="z-50 w-[340px] max-w-[calc(100vw-16px)] rounded-lg border border-border bg-popover p-1 text-popover-foreground shadow-md outline-none"
          onOpenAutoFocus={(event) => {
            event.preventDefault();
            inputRef.current?.focus();
          }}
          onCloseAutoFocus={(event) => {
            if (skipRestoreFocus.current) {
              skipRestoreFocus.current = false;
              event.preventDefault();
            }
          }}
        >
          {panel}
        </PopoverPrimitive.Content>
      </PopoverPrimitive.Portal>
    </PopoverPrimitive.Root>
  );
}
