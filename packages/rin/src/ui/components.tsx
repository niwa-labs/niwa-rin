/**
 * Shared presentation chrome for Rin's trusted Studio screens built on `@niwa-labs/niwa/ui` + `@niwa-labs/niwa/ui-kit`.
 */

import type { ReactNode } from "react";
import { target, useNavigation, type ScreenLayout } from "@niwa-labs/niwa/ui";
import { Button, Card, Disclosure } from "@niwa-labs/niwa/ui-kit";

import { rawText, technical } from "./view.ts";

export type RinScreenId = "rin.now" | "rin.attention" | "rin.inbox" | "rin.cases" | "rin.charter";

const RIN_NAV_ITEMS: ReadonlyArray<{ readonly id: RinScreenId; readonly label: string }> = [
  { id: "rin.now", label: "Сейчас" },
  { id: "rin.attention", label: "Внимание" },
  { id: "rin.inbox", label: "Входящие" },
  { id: "rin.cases", label: "Дела" },
  { id: "rin.charter", label: "Устав" },
];

export function RinScreenNav({ active, layout }: { readonly active: RinScreenId; readonly layout: ScreenLayout }) {
  const nav = useNavigation();
  if (layout === "card") return null;
  return (
    <nav aria-label="Разделы Рин" className="flex flex-wrap items-center gap-1.5">
      {RIN_NAV_ITEMS.map((item) => (
        <Button
          key={item.id}
          type="button"
          size="sm"
          variant={item.id === active ? "default" : "outline"}
          aria-current={item.id === active ? "page" : undefined}
          onClick={() => nav.navigate(target.screen(item.id))}
        >
          {item.label}
        </Button>
      ))}
    </nav>
  );
}

export function SectionCard({
  title,
  actions,
  children,
}: {
  readonly title: ReactNode;
  readonly actions?: ReactNode;
  readonly children: ReactNode;
}) {
  return (
    <Card className="space-y-3 p-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h2 className="text-base font-semibold">{title}</h2>
        {actions}
      </div>
      {children}
    </Card>
  );
}

export function Quiet({ children }: { readonly children: ReactNode }) {
  return <p className="text-sm text-muted-foreground">{children}</p>;
}

export function Pager({
  hasPrev,
  hasNext,
  onPrev,
  onNext,
  prevLabel = "Назад",
  nextLabel = "Дальше",
}: {
  readonly hasPrev: boolean;
  readonly hasNext: boolean;
  readonly onPrev: () => void;
  readonly onNext: () => void;
  readonly prevLabel?: string;
  readonly nextLabel?: string;
}) {
  if (!hasPrev && !hasNext) return null;
  return (
    <div className="flex items-center gap-2 pt-1">
      {hasPrev ? (
        <Button type="button" variant="outline" size="sm" onClick={onPrev}>
          {prevLabel}
        </Button>
      ) : null}
      {hasNext ? (
        <Button type="button" variant="outline" size="sm" onClick={onNext}>
          {nextLabel}
        </Button>
      ) : null}
    </div>
  );
}

export function RawDisclosure({
  value,
  caption = "Исходный текст",
  limit = 160,
}: {
  readonly value: unknown;
  readonly caption?: string;
  readonly limit?: number;
}) {
  const raw = rawText(value);
  if (!raw || (!technical(value) && raw.length <= limit)) return null;
  return (
    <Disclosure label={caption}>
      <pre className="max-h-60 overflow-auto rounded-md bg-muted/50 p-2 text-xs whitespace-pre-wrap break-words">
        {raw}
      </pre>
    </Disclosure>
  );
}
