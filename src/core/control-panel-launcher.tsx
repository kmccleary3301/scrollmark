import { ScrollmarkIcon } from '@/components/scrollmark-icon';

type ControlPanelLauncherProps = {
  onToggle: () => void;
};

/** v1.5.0 squirrel launcher; themes only change its color. */
export function ControlPanelLauncher({ onToggle }: ControlPanelLauncherProps) {
  return (
    <div
      onClick={onToggle}
      title="Toggle Scrollmark panel"
      class="group w-12 h-12 fixed top-[60%] left-[-20px] cursor-pointer bg-transparent text-sm-fg"
    >
      <div class="w-full h-full origin origin-[bottom_center] transition-all duration-200 group-hover:translate-x-[5px] group-hover:rotate-[20deg] opacity-50 group-hover:opacity-90">
        <ScrollmarkIcon class="h-full w-full" />
      </div>
    </div>
  );
}
