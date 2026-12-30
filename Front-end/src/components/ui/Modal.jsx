import { useEffect, useId, useRef } from "react";
import { Card } from ".";
import { X } from "./icons";

// A small dialog (add an event, an event's details): a card over a scrim. Escape or the scrim closes it,
// and focus moves into it once, when it opens, and back to where it was when it closes. (`onClose` is often a new
// function on every render of the page behind: it's kept in a ref, so a re-render doesn't move the focus while typing.)
function Modal({ title, color = "yellow", icon, className = "", onClose, children }) {
  const titleId = useId();
  const ref = useRef(null);
  const close = useRef(onClose);
  useEffect(() => {
    close.current = onClose;
  });

  useEffect(() => {
    const before = document.activeElement;
    ref.current?.querySelector("input, textarea, select, button:not(.close)")?.focus();
    const onKey = (e) => e.key === "Escape" && close.current();
    window.addEventListener("keydown", onKey);
    return () => {
      window.removeEventListener("keydown", onKey);
      before?.focus?.();
    };
  }, []);

  return (
    <div className="modal-scrim" onMouseDown={(e) => e.target === e.currentTarget && onClose()}>
      <div ref={ref} role="dialog" aria-modal="true" aria-labelledby={titleId} className={`modal ${className}`}>
        <Card
          title={<span id={titleId}>{title}</span>}
          color={color}
          icon={icon}
          actions={
            <button type="button" className="btn icon-btn surface close" onClick={onClose} aria-label="Close">
              <X />
            </button>
          }
        >
          {children}
        </Card>
      </div>
    </div>
  );
}

export default Modal;
