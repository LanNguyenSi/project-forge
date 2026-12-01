interface AlertProps {
  children: React.ReactNode;
  variant?: "error" | "success" | "warning" | "info";
  onClose?: () => void;
  className?: string;
}

const variantStyles: Record<NonNullable<AlertProps["variant"]>, string> = {
  error:   "border-l-danger bg-danger/10 text-danger",
  success: "border-l-success bg-success/10 text-success",
  warning: "border-l-warning bg-warning/10 text-warning",
  info:    "border-l-forge-ash bg-forge-steel text-forge-mist",
};

// Errors interrupt (role=alert, assertive); everything else is announced
// politely (role=status) so a success toast does not cut off a screen reader.
const variantRoles: Record<NonNullable<AlertProps["variant"]>, "alert" | "status"> = {
  error:   "alert",
  success: "status",
  warning: "status",
  info:    "status",
};

export function Alert({
  children,
  variant = "info",
  onClose,
  className = "",
}: AlertProps) {
  return (
    <div
      role={variantRoles[variant]}
      className={`border-l-2 rounded-r-btn pl-4 pr-4 py-3 text-sm ${variantStyles[variant]} ${className}`}
    >
      <div className="flex items-start gap-3">
        <div className="flex-1">{children}</div>
        {onClose && (
          <button
            onClick={onClose}
            aria-label="Close"
            className="inline-flex h-11 w-11 shrink-0 items-center justify-center -my-2.5 -mr-2.5 opacity-80 hover:opacity-100 focus-visible:opacity-100 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-current text-lg leading-none transition"
          >
            &times;
          </button>
        )}
      </div>
    </div>
  );
}
