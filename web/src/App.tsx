import React, {useEffect, useState} from 'react';
import {HarnessProvider} from '@temporalio/agent-harness-react';
import {Home} from './Home';
import {Project} from './Project';

const route = () => /^#\/v\/([A-Za-z0-9._-]+)/.exec(location.hash)?.[1] ?? null;

export const App: React.FC = () => {
  const [sessionId, setSessionId] = useState(route);
  useEffect(() => {
    const onHash = () => setSessionId(route());
    window.addEventListener('hashchange', onHash);
    return () => window.removeEventListener('hashchange', onHash);
  }, []);
  return <HarnessProvider>{sessionId ? <Project key={sessionId} sessionId={sessionId} /> : <Home />}</HarnessProvider>;
};
