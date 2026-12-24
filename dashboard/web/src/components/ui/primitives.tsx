// [INPUT]: 依赖 react 与 ../../lib/utils 的 cn 类名合并器
// [OUTPUT]: 导出 Badge、Button、IconButton、MicroLabel、SegmentedControl 与 EmptyState 原子设计系统原语
// [POS]: dashboard/web/src/components/ui 的 Nova 风格基础控件库，供全前端组件统一复用
// [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md

import React from "react";

import { cn } from "../../lib/utils";

export type BadgeTone = "neutral" | "green" | "red" | "amber" | "blue";

const badgeToneClasses: Record<BadgeTone, string> = {
  neutral:
    "border-[var(--border)] bg-[var(--surface)] text-[var(--muted-foreground)]",
  green:
    "border-[var(--green-border)] bg-[var(--green-bg)] text-[var(--green)]",
  red: "border-[var(--red-border)] bg-[var(--red-bg)] text-[var(--red)]",
  amber:
    "border-[var(--amber-border)] bg-[var(--amber-bg)] text-[var(--amber)]",
  blue: "border-[var(--blue-border)] bg-[var(--blue-bg)] text-[var(--blue)]",
};

export function Badge({
  tone = "neutral",
  mono = false,
  className,
  children,
  ...rest
}: React.HTMLAttributes<HTMLSpanElement> & {
  tone?: BadgeTone;
  mono?: boolean;
}) {
  return (
    <span
      {...rest}
      className={cn(
        "inline-flex h-[20px] items-center gap-1 rounded-[var(--radius-sm)] border px-1.5 text-[10.5px] font-medium leading-none whitespace-nowrap",
        mono && "font-mono tabular",
        badgeToneClasses[tone],
        className,
      )}
    >
      {children}
    </span>
  );
}

export type ButtonVariant =
  | "primary"
  | "secondary"
  | "ghost"
  | "danger"
  | "amber";
export type ButtonSize = "xs" | "sm" | "md";

const variantClasses: Record<ButtonVariant, string> = {
  primary:
    "border-[var(--primary)] bg-[var(--primary)] text-[var(--primary-foreground)] hover:opacity-88",
  secondary:
    "border-[var(--border-strong)] bg-[var(--surface)] text-[var(--foreground)] hover:bg-[var(--surface-hover)]",
  ghost:
    "border-transparent bg-transparent text-[var(--muted-foreground)] hover:border-[var(--border)] hover:bg-[var(--surface)] hover:text-[var(--foreground)]",
  danger:
    "border-[var(--red-border)] bg-[var(--red-bg)] text-[var(--red)] hover:opacity-85",
  amber:
    "border-[var(--amber-border)] bg-[var(--amber-bg)] text-[var(--amber)] hover:opacity-85",
};

const sizeClasses: Record<ButtonSize, string> = {
  xs: "h-6 gap-1 px-2 text-[10.5px]",
  sm: "h-7 gap-1.5 px-2.5 text-[11.5px]",
  md: "h-8 gap-1.5 px-3 text-[12px]",
};

export interface ButtonProps extends React.ButtonHTMLAttributes<HTMLButtonElement> {
  variant?: ButtonVariant;
  size?: ButtonSize;
}

export const Button = React.forwardRef<HTMLButtonElement, ButtonProps>(
  function Button(
    { variant = "secondary", size = "sm", type = "button", className, ...props },
    ref,
  ) {
    return (
      <button
        ref={ref}
        type={type}
        className={cn(
          "inline-flex shrink-0 cursor-pointer items-center justify-center rounded-[var(--radius-md)] border font-medium whitespace-nowrap transition-colors disabled:pointer-events-none disabled:cursor-not-allowed disabled:opacity-40",
          variantClasses[variant],
          sizeClasses[size],
          className,
        )}
        {...props}
      />
    );
  },
);
Button.displayName = "Button";

const iconSizeClasses: Record<ButtonSize, string> = {
  xs: "h-6 w-6 p-0",
  sm: "h-7 w-7 p-0",
  md: "h-8 w-8 p-0",
};

export function IconButton({
  label,
  active = false,
  size = "sm",
  className,
  children,
  ...props
}: Omit<ButtonProps, "children"> & {
  label: string;
  active?: boolean;
  children: React.ReactNode;
}) {
  return (
    <Button
      aria-label={label}
      title={label}
      size={size}
      className={cn(
        iconSizeClasses[size],
        active &&
          "border-[var(--border-strong)] bg-[var(--surface-elevated)] text-[var(--foreground)]",
        className,
      )}
      {...props}
    >
      {children}
    </Button>
  );
}

export const Input = React.forwardRef<
  HTMLInputElement,
  React.InputHTMLAttributes<HTMLInputElement>
>(function Input({ className, ...props }, ref) {
  return (
    <input
      ref={ref}
      className={cn(
        "h-8 min-w-0 rounded-[var(--radius-md)] border border-[var(--border)] bg-[var(--surface)] px-2.5 text-[12px] text-[var(--foreground)] outline-none placeholder:text-[var(--subtle-foreground)] focus:border-[var(--border-strong)]",
        className,
      )}
      {...props}
    />
  );
});
Input.displayName = "Input";

export function Select({
  className,
  ...props
}: React.SelectHTMLAttributes<HTMLSelectElement>) {
  return (
    <select
      className={cn(
        "h-7 max-w-[150px] cursor-pointer rounded-[var(--radius-md)] border border-[var(--border)] bg-[var(--surface)] px-2 text-[11.5px] text-[var(--foreground)] outline-none",
        className,
      )}
      {...props}
    />
  );
}

export function Separator({ className }: { className?: string }) {
  return <span className={cn("h-full w-px bg-[var(--border)]", className)} />;
}

export function MicroLabel({
  children,
  className,
}: {
  children: React.ReactNode;
  className?: string;
}) {
  return (
    <span
      className={cn(
        "text-[9px] font-semibold uppercase tracking-[0.12em] text-[var(--subtle-foreground)]",
        className,
      )}
    >
      {children}
    </span>
  );
}

export function EmptyState({
  title,
  description,
  className,
}: {
  title: React.ReactNode;
  description?: React.ReactNode;
  className?: string;
}) {
  return (
    <div
      className={cn(
        "flex min-h-28 flex-col items-center justify-center gap-1 rounded-[var(--radius-md)] border border-dashed border-[var(--border)] px-4 text-center",
        className,
      )}
    >
      <span className="text-[11.5px] font-medium text-[var(--muted-foreground)]">
        {title}
      </span>
      {description && (
        <span className="max-w-[28rem] text-[10.5px] leading-4 text-[var(--subtle-foreground)]">
          {description}
        </span>
      )}
    </div>
  );
}
