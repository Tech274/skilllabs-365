import { motion } from "framer-motion";
import { LucideIcon } from "lucide-react";
import { Link } from "react-router-dom";
import { cn } from "@/lib/utils";

interface MetricCardProps {
  title: string;
  value: string | number;
  subtitle?: string;
  icon: LucideIcon;
  trend?: { value: number; label: string };
  variant?: 'default' | 'primary' | 'success' | 'warning' | 'destructive';
  /** Navigate to this route when the card is clicked */
  to?: string;
  /** Custom click handler (used when `to` is not provided) */
  onClick?: () => void;
  /** Accessible description of the click action */
  actionLabel?: string;
}


const glowMap = {
  default: '',
  primary: 'glow-primary',
  success: 'glow-success',
  warning: 'glow-warning',
  destructive: 'glow-destructive',
};

const iconBgMap = {
  default: 'bg-secondary',
  primary: 'bg-primary/10',
  success: 'bg-success/10',
  warning: 'bg-warning/10',
  destructive: 'bg-destructive/10',
};

const iconColorMap = {
  default: 'text-muted-foreground',
  primary: 'text-primary',
  success: 'text-success',
  warning: 'text-warning',
  destructive: 'text-destructive',
};

export function MetricCard({ title, value, subtitle, icon: Icon, trend, variant = 'default', to, onClick, actionLabel }: MetricCardProps) {
  const interactive = Boolean(to || onClick);

  const body = (
    <div className="flex items-start justify-between">
      <div className="space-y-1">
        <p className="text-xs font-medium text-muted-foreground uppercase tracking-wider">{title}</p>
        <p className="text-2xl font-semibold text-foreground font-mono">{value}</p>
        <p className={cn("text-xs text-muted-foreground", !subtitle && "invisible")}>{subtitle || "—"}</p>
        {trend && (
          <p className={cn("text-xs font-medium", trend.value > 0 ? "text-success" : "text-destructive")}>
            {trend.value > 0 ? '↑' : '↓'} {Math.abs(trend.value)}% {trend.label}
          </p>
        )}
        {interactive && actionLabel && (
          <p className="text-xs font-medium text-primary">{actionLabel} →</p>
        )}
      </div>
      <div className={cn("flex h-10 w-10 items-center justify-center rounded-lg", iconBgMap[variant])}>
        <Icon className={cn("h-5 w-5", iconColorMap[variant])} />
      </div>
    </div>
  );

  const className = cn(
    "block w-full min-h-[108px] text-left rounded-xl border border-border bg-card p-5 transition-all hover:border-primary/30",
    glowMap[variant],
    interactive && "cursor-pointer hover:bg-muted/20 hover:border-primary/50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 focus-visible:ring-offset-background"
  );

  return (
    <motion.div initial={{ opacity: 0, y: 12 }} animate={{ opacity: 1, y: 0 }}>
      {to ? (
        <Link to={to} className={className} aria-label={`${title}: ${value}. ${actionLabel ?? "View details"}`}>
          {body}
        </Link>
      ) : onClick ? (
        <button type="button" onClick={onClick} className={className} aria-label={`${title}: ${value}. ${actionLabel ?? "View details"}`}>
          {body}
        </button>
      ) : (
        <div className={className}>{body}</div>
      )}
    </motion.div>
  );

}
