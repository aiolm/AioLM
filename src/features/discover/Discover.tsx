import './discover.css';
import type { DiscoverProps } from './lib/discoverControllerTypes';
import DiscoverView from './components/DiscoverView';
import { useDiscoverController } from './hooks/useDiscoverController';

export default function DiscoverPanel(props: DiscoverProps) {
  return <DiscoverView controller={useDiscoverController(props)} />;
}
