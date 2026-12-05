import { useEffect, useState } from 'react';

export type ExtractedTestCaseItem = {
  id: string;
  title: string;
  description: string;
  filePath: string;
  line: number;
  code: string;
  result: string;
};

export function TestCasesByFeatureAccordion({
  testCases,
  existingFeatures,
  defaultOpen = false,
  title = 'Test cases by existing feature',
}: {
  testCases: ExtractedTestCaseItem[];
  existingFeatures: Array<Record<string, any>>;
  defaultOpen?: boolean;
  title?: string;
}) {
  const [filterText, setFilterText] = useState('');
  const [statusFilter, setStatusFilter] = useState<'all' | 'passed' | 'failed' | 'skipped' | 'not_run'>('all');

  if (!testCases.length) return null;

  const query = filterText.trim().toLowerCase();
  const matchFeature = (tc: { title: string; filePath: string }) => {
    if (!existingFeatures.length) return 'General / Repository tests';
    const tcLower = `${tc.filePath} ${tc.title}`.toLowerCase();
    let bestName = 'General / Unmapped tests';
    let bestScore = 0;
    for (const feat of existingFeatures) {
      const featName = String(feat.name ?? 'Feature');
      let score = 0;
      const modPath = typeof feat.module_path === 'string' ? feat.module_path.trim().toLowerCase() : '';
      if (modPath && (tc.filePath.toLowerCase() === modPath || tc.filePath.toLowerCase().startsWith(`${modPath}/`))) {
        score += 10 + Math.min(10, modPath.split('/').length);
      }
      const evFiles = Array.isArray(feat.evidence_files) ? feat.evidence_files : [];
      for (const ev of evFiles) {
        if (typeof ev !== 'string') continue;
        const evLower = ev.toLowerCase();
        const evDir = evLower.includes('/') ? evLower.slice(0, evLower.lastIndexOf('/')) : '';
        const evStem = (evLower.split('/').pop() ?? '').replace(/\.[^.]+$/, '');
        if (evDir && tc.filePath.toLowerCase().startsWith(`${evDir}/`)) score += 6;
        if (evStem.length >= 3 && tc.filePath.toLowerCase().includes(evStem)) score += 8;
      }
      const nameTokens = featName.toLowerCase().split(/[^a-z0-9]+/).filter(t => t.length >= 3);
      for (const tok of nameTokens) {
        if (tcLower.includes(tok)) score += 4;
      }
      const keySyms = Array.isArray(feat.key_symbols) ? feat.key_symbols : [];
      for (const sym of keySyms) {
        const symName = (typeof sym === 'string' ? sym : String(sym?.name ?? '')).toLowerCase();
        if (symName.length >= 3 && tcLower.includes(symName)) score += 3;
      }
      if (score > bestScore) {
        bestScore = score;
        bestName = featName;
      }
    }
    return bestName;
  };

  const filtered = testCases.filter(tc =>
    (statusFilter === 'all' || tc.result === statusFilter)
    && (!query || tc.title.toLowerCase().includes(query) || tc.filePath.toLowerCase().includes(query) || matchFeature(tc).toLowerCase().includes(query)),
  );
  const grouped = new Map<string, typeof filtered>();
  for (const tc of filtered) {
    const featureName = matchFeature(tc);
    const list = grouped.get(featureName) ?? [];
    list.push(tc);
    grouped.set(featureName, list);
  }
  const groups = Array.from(grouped.entries()).sort((a, b) => {
    if (a[0] === 'General / Unmapped tests') return 1;
    if (b[0] === 'General / Unmapped tests') return -1;
    return b[1].length - a[1].length;
  });

  const passedCount = testCases.filter(c => c.result === 'passed').length;
  const failedCount = testCases.filter(c => c.result === 'failed').length;
  const skippedCount = testCases.filter(c => c.result === 'skipped').length;

  return <details className="benchmark-evidence" style={{ margin: '10px 0 0' }} open={defaultOpen}>
    <summary>{title} ({testCases.length} across {groups.length} {groups.length === 1 ? 'feature' : 'features'}) · {passedCount} passed · {failedCount} failed · {skippedCount} skipped</summary>
    <div style={{ padding: '10px 12px', display: 'grid', gap: '8px' }}>
      <div style={{ display: 'flex', gap: '8px', flexWrap: 'wrap' }}>
        <input
          type="search"
          placeholder="Filter by feature, test title, or file"
          value={filterText}
          onChange={event => setFilterText(event.target.value)}
          style={{ flex: 1, minWidth: '220px' }}
        />
        <select
          value={statusFilter}
          onChange={event => setStatusFilter(event.target.value as any)}
        >
          <option value="all">All results ({testCases.length})</option>
          <option value="passed">Passed ({passedCount})</option>
          <option value="failed">Failed ({failedCount})</option>
          <option value="skipped">Skipped ({skippedCount})</option>
          <option value="not_run">Not run</option>
        </select>
      </div>
      <div style={{ maxHeight: '520px', overflowY: 'auto', display: 'grid', gap: '8px' }}>
        {groups.map(([featureName, cases]) => {
          const fPassed = cases.filter(c => c.result === 'passed').length;
          const fFailed = cases.filter(c => c.result === 'failed').length;
          const fSkipped = cases.filter(c => c.result === 'skipped').length;
          return <details key={featureName} className="reference-repository-evidence" open={groups.length <= 4}>
            <summary style={{ display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap' }}>
              <span>{featureName}</span>
              <span className="analysis-tag">{cases.length} test cases</span>
              {fPassed > 0 && <span className="status green">{fPassed} passed</span>}
              {fFailed > 0 && <span className="status amber">{fFailed} failed</span>}
              {fSkipped > 0 && <span className="status gray">{fSkipped} skipped</span>}
            </summary>
            <div style={{ padding: '8px', display: 'grid', gap: '6px' }}>
              {cases.slice(0, 120).map(tc => (
                <details key={tc.id} style={{ border: '1px solid #e5e9f0', borderRadius: '6px', padding: '6px 10px', background: '#fff' }}>
                  <summary style={{ display: 'flex', alignItems: 'center', gap: '8px', cursor: 'pointer', fontSize: '12px' }}>
                    <span className={`status ${tc.result === 'passed' ? 'green' : tc.result === 'failed' ? 'amber' : 'gray'}`}>{tc.result}</span>
                    <strong style={{ color: '#344054' }}>{tc.title}</strong>
                    <code style={{ marginLeft: 'auto', color: '#667085', fontSize: '11px' }}>{tc.filePath}:{tc.line}</code>
                  </summary>
                  <div className="reference-command-evidence" style={{ marginTop: '8px', padding: '8px 0 0', borderTop: '1px solid #edf0f4' }}>
                    <p style={{ color: '#475467', margin: '0 0 6px' }}>
                      <strong>Feature:</strong> {featureName} · <strong>Description:</strong> {tc.description} · <strong>Result:</strong> {tc.result}
                    </p>
                    <pre>{tc.code}</pre>
                  </div>
                </details>
              ))}
              {cases.length > 120 && <p className="analysis-hint" style={{ margin: '4px 0 0' }}>Showing first 120 of {cases.length} test cases in this feature. Use the filter above to narrow down.</p>}
            </div>
          </details>;
        })}
        {groups.length === 0 && <p className="analysis-hint" style={{ margin: '4px 0 0' }}>No test cases match this filter.</p>}
      </div>
    </div>
  </details>;
}

export function RemoteTestCasesByFeature({
  endpoint,
  refreshKey,
  defaultOpen = false,
}: {
  endpoint: string;
  refreshKey: string;
  defaultOpen?: boolean;
}) {
  const [data, setData] = useState<{
    testCases: ExtractedTestCaseItem[];
    regressionTestCases?: ExtractedTestCaseItem[];
    newFeatureTestCases?: ExtractedTestCaseItem[];
    existingFeatures: Array<Record<string, any>>;
  }>({ testCases: [], existingFeatures: [] });

  useEffect(() => {
    let active = true;
    fetch(endpoint)
      .then(async res => {
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        return res.json() as Promise<{
          testCases?: ExtractedTestCaseItem[];
          regressionTestCases?: ExtractedTestCaseItem[];
          newFeatureTestCases?: ExtractedTestCaseItem[];
          existingFeatures?: Array<Record<string, any>>;
        }>;
      })
      .then(res => {
        if (active) {
          setData({
            testCases: Array.isArray(res.testCases) ? res.testCases : [],
            regressionTestCases: Array.isArray(res.regressionTestCases) ? res.regressionTestCases : undefined,
            newFeatureTestCases: Array.isArray(res.newFeatureTestCases) ? res.newFeatureTestCases : undefined,
            existingFeatures: Array.isArray(res.existingFeatures) ? res.existingFeatures : [],
          });
        }
      })
      .catch(() => {
        if (active) setData({ testCases: [], existingFeatures: [] });
      });
    return () => { active = false; };
  }, [endpoint, refreshKey]);

  if (data.regressionTestCases !== undefined || data.newFeatureTestCases !== undefined) {
    return (
      <>
        {data.newFeatureTestCases && data.newFeatureTestCases.length > 0 && (
          <TestCasesByFeatureAccordion
            title="New feature tests"
            testCases={data.newFeatureTestCases}
            existingFeatures={data.existingFeatures}
            defaultOpen
          />
        )}
        {data.regressionTestCases && data.regressionTestCases.length > 0 && (
          <TestCasesByFeatureAccordion
            title="Existing regression tests"
            testCases={data.regressionTestCases}
            existingFeatures={data.existingFeatures}
            defaultOpen={defaultOpen}
          />
        )}
      </>
    );
  }

  return (
    <TestCasesByFeatureAccordion
      testCases={data.testCases}
      existingFeatures={data.existingFeatures}
      defaultOpen={defaultOpen}
    />
  );
}
