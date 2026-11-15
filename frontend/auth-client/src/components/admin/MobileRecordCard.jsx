export const MobileRecordCard = ({
  className,
  title,
  subtitle,
  meta,
  badge,
  actions,
  topRight,
  onPress,
  disabled,
  children,
  style,
}) => {
  const handleKeyDown = (e) => {
    if (disabled) return;
    if (e.key === "Enter" || e.key === " ") {
      e.preventDefault();
      onPress?.();
    }
  };

  return (
    <div
      role="button"
      tabIndex={disabled ? -1 : 0}
      onClick={disabled ? undefined : onPress}
      onKeyDown={handleKeyDown}
      aria-disabled={disabled}
      className={
        "flex flex-col gap-3 rounded-[16px] border-[0.5px] border-white/[0.07] bg-[#0f0f18] " +
        "p-4 sm:p-5 transition-all hover:bg-white/[0.02] cursor-pointer focus:outline-none focus:ring-2 focus:ring-[#7c6cff]/50 " +
        (className || "")
      }
      style={style}
    >
      <div className="flex items-start justify-between gap-3">
        <div className="min-w-0 flex-1">
          {title && (
            <div className="flex items-baseline gap-2 mb-0.5">
              <h3 className="font-medium text-[#ededf2] text-[15px] sm:text-[17px] leading-tight break-words">
                {title}
              </h3>
              {badge && <span className={badge}>{badge.children}</span>}
            </div>
          )}
          {subtitle && (
            <p className="text-[12px] text-[#9a9aae] break-words leading-relaxed">
              {subtitle}
            </p>
          )}
        </div>
        <div className="flex items-center gap-2 shrink-0">
          {topRight}
          <svg
            width="16"
            height="16"
            viewBox="0 0 24 24"
            fill="none"
            stroke="#6a6a7c"
            strokeWidth="1.5"
            strokeLinecap="round"
            strokeLinejoin="round"
            className="shrink-0 mt-0.5"
          >
            <polyline points="9 18 15 12 9 6" />
            <path d="M18 15v3a2 2 0 0 1-2 2H3a2 2 0 0 1-2-2V3a2 2 0 0 1 2-2h8a2 2 0 0 1 2 2v3" />
          </svg>
        </div>
      </div>

      {meta && (
        <div className="flex flex-wrap items-center gap-2 sm:gap-3 text-xs text-[#6a6a7c] mt-0.5">
          {meta}
        </div>
      )}

      {children && <div className="mt-1">{children}</div>}

      {actions && (
        <div className="flex gap-2 sm:gap-3 mt-2 pt-2 border-t border-white/[0.05]">
          {actions}
        </div>
      )}
    </div>
  );
};

export const RecordDetailSheet = ({
  isOpen,
  onClose,
  title,
  children,
  tabletMode,
}) => {
  return (
    <>
      {isOpen && (
        <>
          <div
            className="fixed inset-0 z-40 bg-black/40 backdrop-blur-sm"
            onClick={onClose}
          />
          <div
            className={`fixed bottom-0 left-0 right-0 z-50 bg-[#0f0f18] border-t border-white/[0.07] shadow-[0_-24px_60px_-28px_rgba(0,0,0,0.7)] ${
              tabletMode
                ? "w-[90vw] max-w-[640px] mx-auto top-[10%] h-[80%] rounded-t-[24px] overflow-hidden"
                : "rounded-t-[24px] overflow-hidden max-h-[90dvh]"
            } flex flex-col`}
          >
            <div className="flex items-center justify-between px-5 sm:px-6 py-4 sm:py-5 border-b border-white/[0.07]">
              <h2 className={`font-bold text-[#ededf2] text-[20px] sm:text-[24px] leading-tight`}>
                {title}
              </h2>
              <button
                type="button"
                onClick={onClose}
                aria-label="Close details"
                className="flex h-9 w-9 items-center justify-center rounded-full border-[0.5px] border-white/[0.07] text-[#9a9aae] hover:text-[#b6abff] transition-colors"
              >
                <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                  <line x1="18" y1="6" x2="6" y2="18" />
                  <line x1="6" y1="6" x2="18" y2="18" />
                </svg>
              </button>
            </div>

            <div className="flex-1 overflow-y-auto p-4 sm:p-6 pb-10 sm:pb-8">
              {children}
            </div>

            <div className="px-4 sm:px-6 py-4 border-t border-white/[0.05]">
              <button
                type="button"
                onClick={onClose}
                className="w-full rounded-[12px] bg-[#7c6cff] px-4 py-3 text-sm font-semibold text-white shadow-[0_8px_22px_-8px_rgba(124,108,255,0.7)] disabled:opacity-60"
              >
                Done
              </button>
            </div>
          </div>
        </>
      )}
    </>
  );
};

export const DetailSection = ({ label, children, className }) => {
  return (
    <div className={["mt-6 sm:mt-8 mb-4", className || ""].join(" ")}>
      <div className="text-[10px] uppercase tracking-[0.1em] text-[#6a6a7c] mb-2">
        {label}
      </div>
      <div className="space-y-2">{children}</div>
    </div>
  );
};

export const DetailField = ({ label, value, className }) => {
  return (
    <div className={["flex items-baseline justify-between gap-3 mb-2.5", className || ""].join(" ")}>
      <span className="text-[12px] text-[#6a6a7c]">{label}</span>
      <span className="text-[#ededf2] font-medium break-words text-right sm:text-left">{value}</span>
    </div>
  );
};

export const DetailActions = ({ children }) => {
  return (
    <div className="mt-4 sm:mt-6 grid grid-cols-1 sm:grid-cols-2 gap-2 sm:gap-3">
      {children}
    </div>
  );
};
