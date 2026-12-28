import { Sparkle, X } from "lucide-react";
import { type ReactNode, useId, useLayoutEffect, useRef } from "react";

export function cx(...classes: Array<string | false | null | undefined>): string {
  return classes.filter(Boolean).join(" ");
}

export function AiBadge({ className }: { className?: string }) {
  return (
    <span
      className={cx(
        "font-vitask-mono border-vitask-teal/40 bg-vitask-teal/15 text-vitask-teal inline-flex shrink-0 items-center gap-[3px] rounded-[3px] border px-[5px] py-[1px] text-[11px] leading-tight tracking-[0.06em] not-italic",
        className,
      )}
    >
      <Sparkle aria-hidden="true" size={10} strokeWidth={2.25} />
      AI
    </span>
  );
}

export function SectionLabel({ children, id }: { children: ReactNode; id?: string }) {
  return (
    <h2
      className="text-vitask-text-tertiary text-[11px] font-medium tracking-[0.08em] uppercase"
      id={id}
    >
      {children}
    </h2>
  );
}

export function Cursor() {
  return (
    <span aria-hidden="true" className="animate-vitask-blink ml-0.5 inline-block">
      ▍
    </span>
  );
}

export const buttonClass = {
  primary:
    "bg-vitask-accent/15 border-vitask-accent/40 hover:bg-vitask-accent/25 hover:border-vitask-accent text-vitask-accent inline-flex items-center justify-center gap-2 rounded border px-4 py-2 text-[13px] font-semibold transition disabled:cursor-not-allowed disabled:opacity-50",
  secondary:
    "border-vitask-border text-vitask-text-secondary hover:border-vitask-border-bright hover:text-vitask-text-primary inline-flex items-center justify-center gap-2 rounded border bg-transparent px-4 py-2 text-[13px] transition disabled:cursor-not-allowed disabled:opacity-50",
  icon: "text-vitask-text-secondary hover:text-vitask-text-primary hover:bg-vitask-elevated inline-flex size-8 items-center justify-center rounded border border-transparent transition",
};

export function ErrorText({ children }: { children: ReactNode }) {
  return (
    <p
      className="border-vitask-coral/30 bg-vitask-coral/10 text-vitask-coral rounded border px-3 py-2 text-xs"
      role="alert"
    >
      {children}
    </p>
  );
}

/** Where the toasts are drawn. Only what is inside an open modal can be used, so the modal takes this along. */
export const toastHost = document.createElement("div");
document.body.append(toastHost);

/** Without `closedby` (Safari), a click outside is told by where the pointer goes down and up again. */
const CLOSED_BY =
  typeof HTMLDialogElement !== "undefined" && "closedBy" in HTMLDialogElement.prototype;
const isOutside = ({ target, currentTarget, clientX: x, clientY: y }: React.PointerEvent) => {
  if (target !== currentTarget) return false;
  const { left, right, top, bottom } = currentTarget.getBoundingClientRect();
  return x < left || x > right || y < top || y > bottom;
};

/** The `ref` of the field that a modal opens with. React's `autoFocus` runs before the modal is open. */
export const focusFirst = (element: HTMLElement | null) => element?.setAttribute("autofocus", "");

/**
 * A modal, open while it is mounted. The browser keeps the focus inside, gives it back afterwards and closes the modal
 * on Escape or a click outside. `className` places it; it needs a heading with the id `titleId`.
 */
export function Modal({
  titleId,
  onClose,
  className,
  children,
}: {
  titleId: string;
  onClose: () => void;
  className: string;
  children: ReactNode;
}) {
  const ref = useRef<HTMLDialogElement>(null);
  const pressedOutside = useRef(false);
  // Before the browser removes the element, which would not give the focus back.
  useLayoutEffect(() => {
    const dialog = ref.current;
    const before = toastHost.parentElement;
    dialog?.showModal();
    dialog?.append(toastHost);
    return () => {
      before?.append(toastHost);
      dialog?.close();
    };
  }, []);
  return (
    <dialog
      aria-labelledby={titleId}
      className={cx(
        "vitask-modal bg-vitask-surface border-vitask-border-bright text-vitask-text-primary shadow-[0_20px_60px_rgba(0,0,0,0.5)]",
        className,
      )}
      // The event comes later, when a strict-mode remount has opened it again.
      onClose={(event) => !event.currentTarget.open && onClose()}
      onPointerDown={(event) => {
        pressedOutside.current = isOutside(event);
      }}
      onPointerUp={(event) => {
        if (!CLOSED_BY && pressedOutside.current && isOutside(event)) onClose();
      }}
      ref={ref}
      {...{ closedby: "any" }}
    >
      {children}
    </dialog>
  );
}

export function ModalHeader({
  title,
  id,
  onClose,
}: {
  title: ReactNode;
  id: string;
  onClose: () => void;
}) {
  return (
    <div className="border-vitask-border flex items-center justify-between border-b px-5 py-4">
      <h2
        className="font-vitask-mono text-vitask-text-primary text-sm font-medium tracking-[-0.01em]"
        id={id}
      >
        {title}
      </h2>
      <button aria-label="Close" className={buttonClass.icon} onClick={onClose} type="button">
        <X aria-hidden="true" size={16} />
      </button>
    </div>
  );
}

/** A modal that slides in from the side, as wide as `className` lets it be. */
export function Drawer({
  title,
  onClose,
  className,
  children,
}: {
  title: string;
  onClose: () => void;
  className: string;
  children: ReactNode;
}) {
  const titleId = useId();
  return (
    <Modal
      className={cx(
        "vitask-drawer-in my-0 mr-0 ml-auto h-dvh max-h-none w-full flex-col border-l open:flex",
        className,
      )}
      onClose={onClose}
      titleId={titleId}
    >
      <ModalHeader id={titleId} onClose={onClose} title={title} />
      {children}
    </Modal>
  );
}
