import { createRoot } from 'react-dom/client';
import { App } from './App';

const host = document.getElementById('root');
if (!host) throw new Error('缺少界面挂载节点');
createRoot(host).render(<App />);
