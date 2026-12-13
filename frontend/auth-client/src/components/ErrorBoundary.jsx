import React from "react";

const SERIF = "font-['Playfair_Display',Georgia,'Times_New_Roman',serif]";

export default class ErrorBoundary extends React.Component {
  state = { hasError: false };

  static getDerivedStateFromError() {
    return { hasError: true };
  }

  componentDidCatch(error, errorInfo) {
    console.error("ErrorBoundary caught an error:", error, errorInfo);
  }

  reset = () => {
    this.setState({ hasError: false });
  };

  render() {
    if (this.state.hasError) {
      return (
        <div role="alert" aria-live="assertive" className="flex flex-col items-center justify-center min-h-[400px] text-center p-6">
          <div className="mb-4 text-[36px]">⚠️</div>
          <h2 className={`${SERIF} mb-2 text-[24px] font-bold text-[#ededf2]`}>
            Something went wrong
          </h2>
          <p className="mb-6 text-[#9a9aae]">
            This page could not be displayed. Please try again.
          </p>
          <button
            type="button"
            onClick={this.reset}
            className="rounded-[12px] bg-[#7c6cff] px-5 py-3 text-sm font-semibold text-white"
          >
            Try again
          </button>
        </div>
      );
    }

    return this.props.children;
  }
}
