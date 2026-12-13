export default function PaginationControls({
  page,
  totalPages,
  onPageChange,
  label,
  disabled = false,
  className = "",
}) {
  if (totalPages <= 1) return null;

  return (
    <nav className={`flex items-center justify-center gap-4 ${className}`} aria-label={label}>
      <button
        type="button"
        onClick={() => onPageChange(Math.max(1, page - 1))}
        disabled={disabled || page === 1}
      >
        Previous
      </button>
      <span aria-live="polite">Page {page} of {totalPages}</span>
      <button
        type="button"
        onClick={() => onPageChange(Math.min(totalPages, page + 1))}
        disabled={disabled || page >= totalPages}
      >
        Next
      </button>
    </nav>
  );
}
