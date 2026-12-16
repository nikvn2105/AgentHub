import React, { useId } from 'react';
import { AgentMood } from '../utils/agent-activity';

export type AgentAvatarSize = 'xs' | 'sm' | 'md' | 'lg';
export type AgentRoleTag = 'lead' | 'exec' | 'critic' | 'system';

interface AgentPalette {
  light: string;
  mid: string;
  deep: string;
  glow: string;
  ring: string;
  shortTag?: string;
  accentStyle: 'codex' | 'claude' | 'agy' | 'pool' | 'hub';
}

function getAgentPalette(agentId?: string | null): AgentPalette {
  const id = (agentId ?? '').toLowerCase();
  if (id === 'codex-1') {
    return {
      light: '#6ee7b7',
      mid: '#10b981',
      deep: '#065f46',
      glow: 'rgba(16, 185, 129, 0.55)',
      ring: '#34d399',
      shortTag: '1',
      accentStyle: 'codex',
    };
  }
  if (id === 'codex-2') {
    return {
      light: '#67e8f9',
      mid: '#06b6d4',
      deep: '#155e75',
      glow: 'rgba(6, 182, 212, 0.55)',
      ring: '#22d3ee',
      shortTag: '2',
      accentStyle: 'codex',
    };
  }
  if (id === 'codex-3') {
    return {
      light: '#7dd3fc',
      mid: '#3b82f6',
      deep: '#1e3a8a',
      glow: 'rgba(59, 130, 246, 0.6)',
      ring: '#60a5fa',
      shortTag: '3',
      accentStyle: 'codex',
    };
  }
  if (id === 'codex-4') {
    return {
      light: '#a5b4fc',
      mid: '#6366f1',
      deep: '#312e81',
      glow: 'rgba(99, 102, 241, 0.55)',
      ring: '#818cf8',
      shortTag: '4',
      accentStyle: 'codex',
    };
  }
  if (id === 'codex-5') {
    return {
      light: '#5eead4',
      mid: '#14b8a6',
      deep: '#115e59',
      glow: 'rgba(20, 184, 166, 0.55)',
      ring: '#2dd4bf',
      shortTag: '5',
      accentStyle: 'codex',
    };
  }
  if (id.includes('pool')) {
    return {
      light: '#5eead4',
      mid: '#0ea5e9',
      deep: '#0f766e',
      glow: 'rgba(14, 165, 233, 0.55)',
      ring: '#38bdf8',
      shortTag: '∞',
      accentStyle: 'pool',
    };
  }
  if (id.includes('claude')) {
    return {
      light: '#fdba74',
      mid: '#f97316',
      deep: '#9a3412',
      glow: 'rgba(249, 115, 22, 0.55)',
      ring: '#fb923c',
      accentStyle: 'claude',
    };
  }
  if (id.includes('agy')) {
    return {
      light: '#e879f9',
      mid: '#9333ea',
      deep: '#4c1d95',
      glow: 'rgba(168, 85, 247, 0.58)',
      ring: '#c084fc',
      accentStyle: 'agy',
    };
  }
  if (id.includes('codex')) {
    return {
      light: '#6ee7b7',
      mid: '#0ea5e9',
      deep: '#075985',
      glow: 'rgba(14, 165, 233, 0.55)',
      ring: '#38bdf8',
      accentStyle: 'codex',
    };
  }
  return {
    light: '#93c5fd',
    mid: '#3b82f6',
    deep: '#1e293b',
    glow: 'rgba(59, 130, 246, 0.45)',
    ring: '#60a5fa',
    accentStyle: 'hub',
  };
}

const SIZE_PX: Record<AgentAvatarSize, number> = {
  xs: 24,
  sm: 32,
  md: 40,
  lg: 48,
};

export interface AgentAvatarProps {
  agentId?: string | null;
  mood?: AgentMood;
  size?: AgentAvatarSize;
  role?: AgentRoleTag;
  className?: string;
  title?: string;
}

/**
 * Custom Dot-inspired luminous orb companion with unique identity per agent
 * and expressive live animations (thinking / working / writing / responding / done / error).
 */
export const AgentAvatar: React.FC<AgentAvatarProps> = ({
  agentId,
  mood = 'idle',
  size = 'sm',
  role,
  className = '',
  title,
}) => {
  const uid = useId().replace(/:/g, '');
  const palette = getAgentPalette(agentId);
  const px = SIZE_PX[size];

  const isBusy =
    mood === 'thinking' || mood === 'working' || mood === 'writing' || mood === 'responding';
  const bodyAnimClass =
    mood === 'thinking'
      ? 'dot-anim-float'
      : mood === 'writing'
        ? 'dot-anim-write'
        : '';

  const ringStroke =
    mood === 'waiting'
      ? '#fbbf24'
      : mood === 'error'
        ? '#fb7185'
        : mood === 'done'
          ? '#34d399'
          : palette.ring;

  return (
    <div
      className={`relative inline-flex items-center justify-center shrink-0 select-none ${className}`}
      style={{ width: px, height: px }}
      title={title ?? agentId ?? 'Agent'}
    >
      {/* Ambient glow aura centered via HTML box (100% concentric on iOS Safari) */}
      {(isBusy || mood === 'waiting') && (
        <span
          className="absolute inset-0.5 rounded-full pointer-events-none dot-anim-html-aura"
          style={{
            boxShadow: `0 0 ${Math.round(px * 0.42)}px ${mood === 'waiting' ? 'rgba(251,191,36,0.55)' : palette.glow}`,
          }}
        />
      )}

      {/* Responding pulse wave centered via HTML box */}
      {mood === 'responding' && (
        <span
          className="absolute inset-0 rounded-full pointer-events-none dot-anim-html-wave"
          style={{ border: `1.5px solid ${ringStroke}` }}
        />
      )}

      <svg
        viewBox="0 0 64 64"
        width={px}
        height={px}
        className="overflow-visible block relative z-10"
        aria-hidden="true"
      >
        <defs>
          <radialGradient id={`orb-${uid}`} cx="34%" cy="28%" r="72%">
            <stop offset="0%" stopColor={palette.light} />
            <stop offset="52%" stopColor={palette.mid} />
            <stop offset="100%" stopColor={palette.deep} />
          </radialGradient>
          <radialGradient id={`gloss-${uid}`} cx="32%" cy="22%" r="42%">
            <stop offset="0%" stopColor="rgba(255,255,255,0.68)" />
            <stop offset="100%" stopColor="rgba(255,255,255,0)" />
          </radialGradient>
        </defs>

        {/* Outer spinning dashed ring using native SVG animateTransform around exact user-space (32, 32) */}
        {mood === 'working' && (
          <circle
            cx="32"
            cy="32"
            r="28.5"
            fill="none"
            stroke={ringStroke}
            strokeWidth="2.4"
            strokeLinecap="round"
            strokeDasharray="16 10 6 10"
          >
            <animateTransform
              attributeName="transform"
              type="rotate"
              from="0 32 32"
              to="360 32 32"
              dur="3s"
              repeatCount="indefinite"
            />
          </circle>
        )}

        {/* Waiting / Thinking concentric breathing ring (opacity-only so center can never drift) */}
        {(mood === 'waiting' || mood === 'thinking') && (
          <circle
            cx="32"
            cy="32"
            r="28.5"
            fill="none"
            stroke={ringStroke}
            strokeWidth="2.2"
          >
            <animate
              attributeName="stroke-opacity"
              values="0.35;0.95;0.35"
              dur="2s"
              repeatCount="indefinite"
            />
          </circle>
        )}

        {/* AGY signature cosmic tilted orbit */}
        {palette.accentStyle === 'agy' && (
          <ellipse
            cx="32"
            cy="32"
            rx="28"
            ry="10"
            fill="none"
            stroke={palette.light}
            strokeWidth="1.7"
            strokeOpacity="0.65"
            transform="rotate(-22 32 32)"
          />
        )}

        {/* Claude signature subtle sunburst crown arc */}
        {palette.accentStyle === 'claude' && (
          <g stroke={palette.light} strokeWidth="2" strokeLinecap="round" strokeOpacity="0.75">
            <line x1="32" y1="3" x2="32" y2="7" />
            <line x1="17" y1="8" x2="20" y2="11" />
            <line x1="47" y1="8" x2="44" y2="11" />
          </g>
        )}

        {/* Main tactile Dot companion sphere (exact center 32, 32) */}
        <g className={bodyAnimClass}>
          <circle cx="32" cy="32" r="22" fill={`url(#orb-${uid})`} />
          {/* Soft glass highlight */}
          <ellipse cx="26" cy="22" rx="11" ry="7" fill={`url(#gloss-${uid})`} />
          {/* Crisp subtle rim */}
          <circle
            cx="32"
            cy="32"
            r="22"
            fill="none"
            stroke="rgba(255,255,255,0.28)"
            strokeWidth="1.2"
          />

          {/* Expressive minimalist Dot eyes */}
          {mood === 'done' ? (
            <g
              fill="none"
              stroke="#ffffff"
              strokeWidth="3.2"
              strokeLinecap="round"
              strokeLinejoin="round"
            >
              <path d="M20 34 Q24 28.5 28 34" />
              <path d="M36 34 Q40 28.5 44 34" />
            </g>
          ) : mood === 'error' ? (
            <g stroke="#ffffff" strokeWidth="3" strokeLinecap="round">
              <line x1="21" y1="29" x2="27" y2="35" />
              <line x1="27" y1="29" x2="21" y2="35" />
              <line x1="37" y1="29" x2="43" y2="35" />
              <line x1="43" y1="29" x2="37" y2="35" />
            </g>
          ) : mood === 'working' ? (
            /* Determined focused eyes */
            <g fill="#ffffff">
              <rect x="20" y="30" width="8" height="4.8" rx="2.4" />
              <rect x="36" y="30" width="8" height="4.8" rx="2.4" />
            </g>
          ) : mood === 'writing' ? (
            /* Eyes gently scanning left-right while writing code */
            <g className="dot-anim-scan" fill="#ffffff">
              <ellipse cx="24" cy="33" rx="3.3" ry="4.4" />
              <ellipse cx="40" cy="33" rx="3.3" ry="4.4" />
            </g>
          ) : mood === 'thinking' ? (
            /* Eyes gazing slightly up-right in thought */
            <g fill="#ffffff">
              <ellipse cx="25.5" cy="30" rx="3.4" ry="4.6" />
              <ellipse cx="41.5" cy="30" rx="3.4" ry="4.6" />
            </g>
          ) : (
            /* Friendly calm eyes with natural blink */
            <g fill="#ffffff">
              <ellipse cx="24" cy="32" rx="3.4" ry="4.8">
                <animate attributeName="ry" values="4.8;4.8;0.6;4.8;4.8" keyTimes="0;0.92;0.95;0.98;1" dur="4.4s" repeatCount="indefinite" />
              </ellipse>
              <ellipse cx="40" cy="32" rx="3.4" ry="4.8">
                <animate attributeName="ry" values="4.8;4.8;0.6;4.8;4.8" keyTimes="0;0.92;0.95;0.98;1" dur="4.4s" repeatCount="indefinite" />
              </ellipse>
              <circle cx="22.8" cy="30.2" r="1.1" fill={palette.light} />
              <circle cx="38.8" cy="30.2" r="1.1" fill={palette.light} />
            </g>
          )}

          {/* Subtle cute mouth curve on responding */}
          {mood === 'responding' && (
            <ellipse
              cx="32"
              cy="41"
              rx="4"
              ry="2.5"
              fill="#ffffff"
              fillOpacity="0.9"
            >
              <animate attributeName="ry" values="1.4;3.2;1.4" dur="0.55s" repeatCount="indefinite" />
            </ellipse>
          )}
        </g>

        {/* Floating thinking dots (top-right) */}
        {mood === 'thinking' && (
          <g fill="#ffffff">
            <circle cx="48" cy="14" r="2.2" className="dot-anim-think-1" />
            <circle cx="54" cy="10" r="2.7" className="dot-anim-think-2" />
            <circle cx="60" cy="6" r="3.1" className="dot-anim-think-3" />
          </g>
        )}

        {/* Writing stylus spark (bottom-right) */}
        {mood === 'writing' && (
          <g className="dot-anim-pen">
            <circle cx="52" cy="49" r="9" fill="#0f172a" stroke="#38bdf8" strokeWidth="1.8" />
            <path
              d="M48 53 L50 47.5 L55.5 44 L57 45.5 L53.5 51 Z"
              fill="#38bdf8"
            />
          </g>
        )}

        {/* Done checkmark micro-badge */}
        {mood === 'done' && (
          <g>
            <circle cx="52" cy="50" r="8.5" fill="#059669" stroke="#0f172a" strokeWidth="2" />
            <path
              d="M48.5 50 L51 52.5 L55.8 47.5"
              fill="none"
              stroke="#ffffff"
              strokeWidth="2.4"
              strokeLinecap="round"
              strokeLinejoin="round"
            />
          </g>
        )}

        {/* Codex #1..#5 / Pool micro-badge at top-left */}
        {palette.shortTag && size !== 'xs' && (
          <g>
            <circle cx="13" cy="13" r="8.5" fill="#0b1220" stroke={palette.ring} strokeWidth="1.8" />
            <text
              x="13"
              y="16.5"
              textAnchor="middle"
              fill="#f8fafc"
              fontSize="10"
              fontWeight="700"
              fontFamily="ui-sans-serif, system-ui, sans-serif"
            >
              {palette.shortTag}
            </text>
          </g>
        )}

        {/* Lead role crown accent at top center */}
        {role === 'lead' && size !== 'xs' && (
          <path
            d="M25 10 L28 5.5 L32 8.5 L36 5.5 L39 10 Z"
            fill="#fbbf24"
            stroke="#0b1220"
            strokeWidth="1.2"
            strokeLinejoin="round"
          />
        )}
      </svg>
    </div>
  );
};
