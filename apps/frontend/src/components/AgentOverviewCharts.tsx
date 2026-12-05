import { useEffect, useMemo, useRef } from 'react';
import ApexCharts, { type ApexOptions } from 'apexcharts';

export type AgentChartStat = {
  agentId: string;
  agentName: string;
  provider: string;
  avgScore: number;
  avgDuration: number;
  totalRuns: number;
  passedRuns: number;
};

function formatDurationLabel(seconds: number): string {
  if (!Number.isFinite(seconds) || seconds <= 0) return '0s';
  if (seconds < 60) return `${Math.round(seconds)}s`;
  const mins = Math.floor(seconds / 60);
  const secs = Math.round(seconds % 60);
  return secs > 0 ? `${mins}m ${secs}s` : `${mins}m`;
}

function ApexChartBox({ options, height = 280 }: { options: ApexOptions; height?: number }) {
  const containerRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    const el = containerRef.current;
    if (!el) return;
    const chart = new ApexCharts(el, {
      ...options,
      chart: {
        ...options.chart,
        height,
      },
    });
    void chart.render();
    return () => {
      chart.destroy();
    };
  }, [options, height]);

  return <div ref={containerRef} style={{ width: '100%', minHeight: height }} />;
}

export function AgentOverviewCharts({ stats }: { stats: AgentChartStat[] }) {
  const categories = useMemo(() => stats.map(s => s.agentName), [stats]);

  const scoreOptions = useMemo<ApexOptions>(() => ({
    chart: {
      type: 'bar',
      toolbar: { show: false },
      fontFamily: 'inherit',
    },
    series: [
      {
        name: 'Avg Score',
        data: stats.map(s => s.avgScore),
      },
    ],
    colors: ['#1d4ed8'],
    plotOptions: {
      bar: {
        borderRadius: 6,
        columnWidth: '48%',
        distributed: false,
        dataLabels: {
          position: 'center',
        },
      },
    },
    dataLabels: {
      enabled: true,
      formatter: (val: number) => `${val}%`,
      style: {
        fontSize: '12px',
        fontWeight: 600,
        colors: [
          ({ dataPointIndex }: { dataPointIndex: number }) =>
            (stats[dataPointIndex]?.avgScore ?? 0) > 0 ? '#ffffff' : '#475467',
        ],
      },
    },
    xaxis: {
      categories,
      axisBorder: { show: false },
      axisTicks: { show: false },
      labels: {
        style: { colors: '#475467', fontSize: '12px' },
      },
    },
    yaxis: {
      min: 0,
      max: 100,
      tickAmount: 5,
      labels: {
        formatter: (val: number) => `${Math.round(val)}%`,
        style: { colors: '#667085', fontSize: '12px' },
      },
    },
    grid: {
      borderColor: '#eaecf0',
      strokeDashArray: 4,
    },
    tooltip: {
      y: {
        formatter: (val: number, opts) => {
          const item = typeof opts?.dataPointIndex === 'number' ? stats[opts.dataPointIndex] : undefined;
          if (!item) return `${val}%`;
          return `${val}% (${item.passedRuns}/${item.totalRuns} passed)`;
        },
      },
    },
  }), [categories, stats]);

  const durationOptions = useMemo<ApexOptions>(() => ({
    chart: {
      type: 'bar',
      toolbar: { show: false },
      fontFamily: 'inherit',
    },
    series: [
      {
        name: 'Avg Duration',
        data: stats.map(s => s.avgDuration),
      },
    ],
    colors: ['#0f766e'],
    plotOptions: {
      bar: {
        borderRadius: 6,
        columnWidth: '48%',
        dataLabels: {
          position: 'center',
        },
      },
    },
    dataLabels: {
      enabled: true,
      formatter: (val: number) => formatDurationLabel(val),
      style: {
        fontSize: '12px',
        fontWeight: 600,
        colors: [
          ({ dataPointIndex }: { dataPointIndex: number }) =>
            (stats[dataPointIndex]?.avgDuration ?? 0) > 0 ? '#ffffff' : '#475467',
        ],
      },
    },
    xaxis: {
      categories,
      axisBorder: { show: false },
      axisTicks: { show: false },
      labels: {
        style: { colors: '#475467', fontSize: '12px' },
      },
    },
    yaxis: {
      min: 0,
      labels: {
        formatter: (val: number) => formatDurationLabel(val),
        style: { colors: '#667085', fontSize: '12px' },
      },
    },
    grid: {
      borderColor: '#eaecf0',
      strokeDashArray: 4,
    },
    tooltip: {
      y: {
        formatter: (val: number, opts) => {
          const item = typeof opts?.dataPointIndex === 'number' ? stats[opts.dataPointIndex] : undefined;
          if (!item) return formatDurationLabel(val);
          return `${formatDurationLabel(val)} (${item.totalRuns} run${item.totalRuns === 1 ? '' : 's'})`;
        },
      },
    },
  }), [categories, stats]);

  if (!stats.length) {
    return (
      <section className="panel" style={{ marginBottom: 14 }}>
        <div className="panel-head">
          <div>
            <span className="eyebrow">Agent Performance</span>
            <h2>Average Score &amp; Duration</h2>
          </div>
        </div>
        <div className="empty-state compact">
          No agents registered yet. Add agents in Settings and run benchmarks to see performance charts.
        </div>
      </section>
    );
  }

  return (
    <div className="field-grid" style={{ marginBottom: 14 }}>
      <section className="panel">
        <div className="panel-head">
          <div>
            <span className="eyebrow">Agent Performance</span>
            <h2>Average Score (%)</h2>
          </div>
        </div>
        <ApexChartBox options={scoreOptions} height={280} />
      </section>

      <section className="panel">
        <div className="panel-head">
          <div>
            <span className="eyebrow">Execution Speed</span>
            <h2>Average Duration</h2>
          </div>
        </div>
        <ApexChartBox options={durationOptions} height={280} />
      </section>
    </div>
  );
}
