import { useState } from "react";
import { useAuth } from "../context/auth-context";
import { useNavigate } from "react-router-dom";
import { useQuizAttempts } from "../queries/subscriptions";
import { formatDateTime as fmtDate } from "../utils/formatDateTime";
import PaginationControls from "../components/PaginationControls";
const SERIF = "font-['Playfair_Display',Georgia,'Times_New_Roman',serif]";

const scoreColor = (pct) =>
  pct >= 80 ? "#5ee08a" : pct >= 50 ? "#f5b942" : "#ff7b7b";

export default function QuizHistory() {
  const { user } = useAuth();
  const navigate = useNavigate();
  const [page, setPage] = useState(1);
  const attemptsQuery = useQuizAttempts(user?.id, page);
  const [expanded, setExpanded] = useState(null);

  const attempts = attemptsQuery.data?.data || [];
  const loadingHistory = attemptsQuery.isPending;
  const loadError = attemptsQuery.error?.response?.data?.message || attemptsQuery.error?.message;

  const total = attemptsQuery.data?.count || 0;
  const average = attemptsQuery.data?.summary?.average || 0;
  const best = attemptsQuery.data?.summary?.best || 0;
  const totalPages = Math.max(1, Math.ceil(total / (attemptsQuery.data?.limit || 10)));

  return (
    <main className="mx-auto w-full max-w-[820px] flex-1 px-4 sm:px-6 pb-8 sm:pt-12 pt-12">
      <div className="flex items-center justify-between mb-6 sm:mb-8">
        <div>
          <button
            type="button"
            onClick={() => navigate("/profile")}
            aria-label="Back to profile"
            className="inline-flex items-center gap-2 text-sm sm:text-base text-[#9a9aae] hover:text-[#ededf2] transition-colors"
          >
            <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
              <path d="m19 12-6-6 6-6" />
              <path d="M12 5l-6 6h14l-6 6" />
            </svg>
            Back to profile
          </button>
          <h1 className={`${SERIF} m-0 mt-2 sm:mt-3 text-[28px] sm:text-[34px] font-extrabold tracking[-0.01em] text-[#ededf2]`}>
            Quiz history
          </h1>
        </div>
      </div>

      {loadingHistory && (
        <div className="py-16 text-center text-[#9a9aae]" role="status" aria-live="polite">
          Loading your attempts...
        </div>
      )}

      {!loadingHistory && loadError && (
        <div className="rounded-[16px] border border-[#fb7185]/20 bg-[#0f0f18] p-6 text-center" role="alert">
          <p className="m-0 text-[#ff9a9a]">{loadError}</p>
          <button
            type="button"
            onClick={() => attemptsQuery.refetch()}
            className="mt-4 rounded-[12px] bg-[#7c6cff] px-5 py-3 text-sm font-semibold text-white"
          >
            Try again
          </button>
        </div>
      )}

      {!loadingHistory && !loadError && attempts.length === 0 && (
        <div className="rounded-[22px] border-[0.5px] border-white/[0.07] bg-[#0f0f18] p-8 sm:p-12 text-center">
          <div className="mb-4 text-[48px]" aria-hidden="true">📝</div>
          <h2 className={`${SERIF} m-0 mb-2 text-[22px] font-bold text-[#ededf2]`}>
            No quizzes saved yet.
          </h2>
          <p className="m-0 text-[#9a9aae]">Take a quiz and save the attempt to see your history here.</p>
        </div>
      )}

      {!loadingHistory && !loadError && attempts.length > 0 && (
        <>
          <div className="mt-5 sm:mt-7 grid grid-cols-3 gap-3 border-t border-white/[0.06] pt-6">
            {[
              { label: "Quizzes taken", value: total },
              { label: "Average score", value: `${average}%` },
              { label: "Best score", value: `${best}%` },
            ].map((s) => (
              <div key={s.label} className="text-center">
                <div className={`${SERIF} text-[26px] font-bold text-[#ededf2]`}>{s.value}</div>
                <div className="text-[11.5px] uppercase tracking-[0.08em] text-[#6a6a7c]">{s.label}</div>
              </div>
            ))}
          </div>

          <div className="mt-6 sm:mt-8 flex flex-col gap-3">
            {attempts.map((a) => {
              const open = expanded === a._id;
              const color = scoreColor(a.percentage);
              return (
                <div key={a._id} className="overflow-hidden rounded-[16px] border-[0.5px] border-white/[0.07] bg-[#0f0f18]">
                  <button
                    type="button"
                    aria-expanded={open}
                    aria-controls={`attempt-${a._id}`}
                    onClick={() => setExpanded(open ? null : a._id)}
                    className="flex w-full cursor-pointer items-center justify-between gap-4 px-5 py-4 text-left"
                  >
                    <div className="min-w-0">
                      <div className="flex items-center gap-3">
                        <span className={`${SERIF} text-[20px] font-bold text-[#ededf2]`}>
                          {a.score}/{a.total}
                        </span>
                        <span
                          className="rounded-full px-2.5 py-0.5 text-[11.5px] font-bold"
                          style={{ color, background: `${color}1f` }}
                        >
                          {a.percentage}%
                        </span>
                      </div>
                      <div className="mt-1 text-[12.5px] text-[#6a6a7c]">{fmtDate(a.createdAt)}</div>
                    </div>

                    <div className="flex items-center gap-3">
                      <div className="hidden h-1.5 w-28 overflow-hidden rounded-full bg-white/[0.06] sm:block">
                        <div className="h-full rounded-full" style={{ width: `${a.percentage}%`, background: color }} />
                      </div>
                      <svg
                        className={`shrink-0 transition-transform ${open ? "rotate-180" : ""}`}
                        width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="#6a6a7c" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"
                      >
                        <path d="m6 9 6 6 6-6" />
                      </svg>
                    </div>
                  </button>

                  {open && (
                    <div id={`attempt-${a._id}`} className="border-t border-white/[0.06] px-5 py-4">
                      {a.quote && (
                        <p className={`${SERIF} m-0 mb-4 text-[14px] italic text-[#b6abff]`}>"{a.quote}"</p>
                      )}
                      <div className="flex flex-col gap-2.5">
                        {a.questions.map((q, i) => (
                          <div key={i} className="rounded-[10px] bg-[#15151f] px-4 py-3">
                            <div className="mb-1 flex items-center gap-2.5">
                              <span className={`flex h-5 w-5 flex-shrink-0 items-center justify-center rounded-full text-[11px] font-bold ${
                                q.isCorrect ? "bg-[rgba(46,184,114,0.14)] text-[#5ee08a]" : "bg-[rgba(255,123,123,0.12)] text-[#ff7b7b]"
                              }`}>
                                {q.isCorrect ? "✓" : "✕"}
                              </span>
                              <span className={`${SERIF} text-[17px] font-bold text-[#ededf2]`}>{q.word}</span>
                            </div>
                            <p className="m-0 text-[13px] leading-[1.55] text-[#5ee08a]">
                              <span className="text-[#6a6a7c]">Correct: </span>{q.correctAnswer}
                            </p>
                            {!q.isCorrect && (
                              <p className="m-0 mt-0.5 text-[13px] leading-[1.55] text-[#ff7b7b]">
                                <span className="text-[#6a6a7c]">You chose: </span>
                                {q.chosenIndex === null || q.chosenIndex === undefined ? "— (skipped)" : q.chosenAnswer}
                              </p>
                            )}
                          </div>
                        ))}
                      </div>
                    </div>
                  )}
                </div>
              );
            })}
          </div>
          <div className="mt-6">
            <PaginationControls
              page={page}
              totalPages={totalPages}
              onPageChange={(nextPage) => { setExpanded(null); setPage(nextPage); }}
              disabled={loadingHistory}
              label="Quiz history pages"
            />
          </div>
        </>
      )}
    </main>
  );
}
