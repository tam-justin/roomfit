import { useEffect, useId, useRef, useState, type ReactNode } from "react";
import { ArrowUp, LoaderCircle, MessagesSquare, X } from "lucide-react";
import { Button } from "../../components/ui/button";
import { inputClass } from "../../components/ui/input";
import { cn } from "../../lib/utils";

const EXAMPLES = ["Move the desk under the window", "Will a 180 x 90 x 85 cm sofa fit?", "Turn the bed 90 degrees"];

export interface ChatBubble {
  id: string;
  role: "user" | "assistant";
  text: string;
  /** How the assistant's turn ended; colours the bubble. */
  tone?: "applied" | "preview" | "refused" | "clarify" | "answer" | "error";
  reasons?: string[];
  /** A small label under the text, e.g. where a product size came from; `warn` asks the user to check it. */
  badge?: { text: string; warn?: boolean };
  /** Buttons under the bubble (Confirm / Discard, Place here, Try again). */
  actions?: ReactNode;
}

/**
 * Collapsible assistant panel. Without `onSend` the composer is disabled and says why.
 * `notice` sits above the composer (e.g. "save your edits first").
 */
export function ChatPanel({
  onClose,
  onSend,
  unavailableReason,
  messages = [],
  busy = false,
  notice,
}: {
  onClose: () => void;
  onSend?: (text: string) => void;
  unavailableReason?: string;
  messages?: ChatBubble[];
  busy?: boolean;
  notice?: ReactNode;
}) {
  const [text, setText] = useState("");
  const inputId = useId();
  const listRef = useRef<HTMLDivElement>(null);
  const disabled = !onSend;
  const send = () => {
    const t = text.trim();
    if (!t || !onSend || busy) return;
    onSend(t);
    setText("");
  };

  useEffect(() => {
    const el = listRef.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [messages.length, busy]);

  return (
    <section aria-label="Assistant" className="flex h-full min-h-0 flex-col border-l border-border bg-surface">
      <header className="flex h-12 shrink-0 items-center justify-between border-b border-border pr-2 pl-4">
        <h2 className="text-base font-semibold">Assistant</h2>
        <Button variant="quiet" size="icon-sm" aria-label="Close assistant" onClick={onClose}>
          <X />
        </Button>
      </header>
      {messages.length === 0 && !busy ? (
        <div className="grid flex-1 content-center justify-items-center gap-3 overflow-y-auto p-6 text-center">
          <span className="grid size-10 place-items-center rounded-full bg-primary-soft text-primary">
            <MessagesSquare className="size-5" aria-hidden />
          </span>
          <div className="grid gap-1">
            <p className="font-semibold">Ask about this room</p>
            <p className="max-w-60 text-sm text-muted-foreground">Move, turn or remove furniture in plain words, or ask whether something fits.</p>
          </div>
          <ul className="mt-1 grid w-full gap-1.5">
            {EXAMPLES.map((ex) => (
              <li key={ex}>
                <button
                  type="button"
                  disabled={disabled}
                  onClick={() => setText(ex)}
                  className="w-full rounded-md border border-border px-3 py-2 text-left text-sm hover:bg-surface-2 focus-visible:outline-2 focus-visible:outline-ring disabled:opacity-60 disabled:hover:bg-transparent"
                >
                  {ex}
                </button>
              </li>
            ))}
          </ul>
        </div>
      ) : (
        <div ref={listRef} className="min-h-0 flex-1 overflow-y-auto px-3 py-4">
          <ol className="grid gap-3" aria-label="Conversation" aria-live="polite">
            {messages.map((m) => (
              <Bubble key={m.id} m={m} />
            ))}
            {busy && (
              <li className="flex items-center gap-2 text-sm text-muted-foreground" role="status">
                <LoaderCircle className="size-4 animate-spin" aria-hidden />
                Thinking…
              </li>
            )}
          </ol>
        </div>
      )}
      <form
        className="grid shrink-0 gap-2 border-t border-border p-3"
        onSubmit={(e) => {
          e.preventDefault();
          send();
        }}
      >
        {notice}
        <label htmlFor={inputId} className="sr-only">
          Message
        </label>
        <div className="flex items-end gap-2">
          <textarea
            id={inputId}
            rows={2}
            value={text}
            disabled={disabled}
            maxLength={500}
            onChange={(e) => setText(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter" && !e.shiftKey) {
                e.preventDefault();
                send();
              }
            }}
            placeholder="Ask to move or fit something"
            className={cn(inputClass, "h-auto resize-none py-2")}
          />
          <Button type="submit" variant="primary" size="icon" aria-label="Send" disabled={disabled || busy || !text.trim()}>
            <ArrowUp />
          </Button>
        </div>
        {disabled && unavailableReason && <p className="text-xs text-muted-foreground">{unavailableReason}</p>}
      </form>
    </section>
  );
}

function Bubble({ m }: { m: ChatBubble }) {
  if (m.role === "user") {
    return (
      <li className="ml-8 justify-self-end rounded-lg rounded-br-sm bg-primary px-3 py-2 text-sm text-primary-foreground" data-role="user">
        {m.text}
      </li>
    );
  }
  return (
    <li
      data-role="assistant"
      data-tone={m.tone}
      className={cn(
        "mr-6 grid gap-2 rounded-lg rounded-bl-sm border px-3 py-2 text-sm",
        m.tone === "refused" || m.tone === "error" ? "border-danger/25 bg-danger-soft" : m.tone === "preview" ? "border-warning/30 bg-warning-soft" : "border-border bg-surface-2",
      )}
    >
      <p className="whitespace-pre-line">{m.text}</p>
      {m.badge && (
        <span
          data-testid="bubble-badge"
          className={cn(
            "justify-self-start rounded-full px-2 py-0.5 text-xs",
            m.badge.warn ? "bg-warning-soft text-warning" : "bg-surface text-muted-foreground",
          )}
        >
          {m.badge.text}
        </span>
      )}
      {m.reasons && m.reasons.length > 0 && (
        <ul className="grid list-disc gap-0.5 pl-4 text-foreground" aria-label="Reasons">
          {m.reasons.map((r) => (
            <li key={r}>{r}</li>
          ))}
        </ul>
      )}
      {m.actions && <div className="flex flex-wrap gap-1.5">{m.actions}</div>}
    </li>
  );
}
