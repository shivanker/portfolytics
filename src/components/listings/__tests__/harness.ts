/**
 * Shared helpers of the listing component tests (not a test file itself). Each test file mocks
 * `next/navigation` with `navigationMock()` so `useLocalParam`'s `history.replaceState` updates
 * the mocked search parameters and re-renders.
 */
import { screen, within } from "@testing-library/react";
import { vi } from "vitest";

export const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });

/** A fetch mock answering by method and path; unknown requests fail the test loudly. */
export type Handler = (body: unknown, url: string) => Response | Promise<Response>;
export function routeFetch(handlers: Record<string, Handler>) {
  return vi.fn(async (url: string, init?: RequestInit) => {
    const method = init?.method ?? "GET";
    const path = url.split("?")[0];
    const handler = handlers[`${method} ${path}`];
    if (!handler) throw new Error(`Unexpected request ${method} ${url}`);
    return handler(init?.body ? JSON.parse(String(init.body)) : undefined, url);
  });
}

/** The request bodies sent to one method and path. */
export function bodiesOf(fetchMock: ReturnType<typeof vi.fn>, key: string): unknown[] {
  return fetchMock.mock.calls
    .filter(([url, init]) => `${(init as RequestInit | undefined)?.method ?? "GET"} ${String(url).split("?")[0]}` === key)
    .map(([, init]) => JSON.parse(String((init as RequestInit).body)));
}

/** The table row (desktop) of an instrument, found by its name. */
export function rowOf(name: string): HTMLTableRowElement {
  const header = screen.getAllByRole("rowheader").find((cell) => cell.textContent?.includes(name));
  if (!header) throw new Error(`No row for ${name}`);
  return header.closest("tr") as HTMLTableRowElement;
}

/** The desktop copy of a row's actions (the phone copy is the same buttons in a row below). */
export function actionsOf(name: string) {
  const cell = rowOf(name).querySelector('[data-cell="actions"]');
  if (!cell) throw new Error(`No actions for ${name}`);
  return within(cell as HTMLElement);
}

/** Names of the instruments the table lists, in order. */
export function listedNames(): string[] {
  return screen.queryAllByRole("rowheader").map((cell) => cell.querySelector("span")?.textContent ?? "");
}
