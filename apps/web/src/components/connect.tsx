import { getModelInfo } from "@repo/flexlib";
import { Key } from "@solid-primitives/keyed";
import { useMatch, useNavigate, useSearchParams } from "@solidjs/router";
import { type ComponentProps, createEffect, createSignal, For, onCleanup, Show } from "solid-js";
import { Dynamic } from "solid-js/web";
import useFlexRadio, { ConnectionState } from "~/context/flexradio";
import MdiCheckNetworkOutline from "~icons/mdi/check-network-outline";
import MdiCloseNetworkOutline from "~icons/mdi/close-network-outline";
import MdiMinusNetworkOutline from "~icons/mdi/minus-network-outline";
import MdiPlusNetworkOutline from "~icons/mdi/plus-network-outline";
import { Badge } from "./ui/badge";
import { Button } from "./ui/button";
import { Card } from "./ui/card";
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
  DialogTrigger,
} from "./ui/dialog";
import {
  DropdownMenu,
  DropdownMenuArrow,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "./ui/dropdown-menu";
import { ProgressCircle } from "./ui/progress-circle";
import { Skeleton } from "./ui/skeleton";
import { Tooltip, TooltipContent, TooltipTrigger } from "./ui/tooltip";
import { ycInConsole, ycRestricted } from "~/lib/yc-role";

const STATUS_MAP: Record<string, ComponentProps<typeof Badge>["variant"]> = {
  Available: "success",
  In_Use: "error",
  Recovery: "warning",
  Updating: "warning",
};

// Youth Console opens SolidSDR at /connect?yc_radio=<host> for the radio the
// operator took, so it connects without the dialog. One try per page load. While
// that try runs the dialog stays hidden behind a "Connecting" line; it appears
// only when the try fails or the radio is not found within YC_AUTO_WAIT_MS.
let ycAutoTried = false;
const YC_AUTO_WAIT_MS = 10_000;
/** waiting: auto-connect running (dialog hidden); done/failed: the dialog behaves as usual. */
const [ycAuto, setYcAuto] = createSignal<"idle" | "waiting" | "done" | "failed">("idle");

export default function Connect() {
  const { connect, disconnect, state, client } = useFlexRadio();

  const navigate = useNavigate();
  const match = useMatch(() => "/connect");
  const open = () => Boolean(match());
  const [params] = useSearchParams();
  const ycHost = () => (typeof params.yc_radio === "string" ? params.yc_radio : "");
  let ycTimer: ReturnType<typeof setTimeout> | undefined;
  let ycSawConnecting = false;
  onCleanup(() => clearTimeout(ycTimer));

  createEffect(() => {
    const host = ycHost();
    if (!host || ycAutoTried || !open()) return;
    if (ycAuto() === "idle") {
      setYcAuto("waiting");
      ycTimer = setTimeout(() => ycAuto() === "waiting" && setYcAuto("failed"), YC_AUTO_WAIT_MS);
    }
    if (state.connectModal.status !== ConnectionState.disconnected) return;
    const radio = state.discoveredRadios[host];
    if (!radio || radio.status !== "Available") return;
    ycAutoTried = true;
    connect({ host: radio.host, port: radio.port });
  });

  // Follow the auto-connect: connected = done; back to disconnected after trying = failed.
  createEffect(() => {
    if (ycAuto() !== "waiting") return;
    const status = state.connectModal.status;
    if (status === ConnectionState.connected) {
      clearTimeout(ycTimer);
      setYcAuto("done");
    } else if (status !== ConnectionState.disconnected) {
      ycSawConnecting = true;
    } else if (ycSawConnecting) {
      clearTimeout(ycTimer);
      setYcAuto("failed");
    }
  });
  const ycHidden = () => open() && ycAuto() === "waiting";
  const ycRadioName = () => {
    const r = state.discoveredRadios[ycHost()];
    return r ? getModelInfo(r.model).modelName : ycHost();
  };

  // Opening the dialog acts as "disconnect" when a connection is live; the
  // RouteGuard in app.tsx handles navigating here on connection loss and
  // away again once connected.
  createEffect((lastOpen) => {
    if (open() && !lastOpen) {
      disconnect();
    }
    return open();
  }, open());

  const label = () =>
    state.clientHandle ? "Disconnect from radio" : "Connect to radio";

  return (
    <>
    <Show when={ycHidden()}>
      <div class="fixed inset-x-0 top-1/3 z-50 flex justify-center pointer-events-none">
        <div class="flex items-center gap-2 rounded-md border fancy-bg-background px-4 py-2 text-sm shadow">
          <ProgressCircle size="xs" value={state.connectModal.stage * 33.33} />
          Connecting to {ycRadioName()}…
        </div>
      </div>
    </Show>
    <Dialog
      open={open() && !ycHidden()}
      onOpenChange={(openState) => {
        (document.activeElement as HTMLElement)?.blur();
        navigate(openState ? "/connect" : "/");
      }}
    >
      <Show when={!ycInConsole}>
      <Tooltip>
        <DialogTrigger
          as={TooltipTrigger}
          class="size-control aspect-square"
          aria-label={label()}
        >
          <Dynamic
            component={
              state.clientHandle
                ? MdiCheckNetworkOutline
                : MdiCloseNetworkOutline
            }
            class="size-full"
          />
        </DialogTrigger>
        <TooltipContent>{label()}</TooltipContent>
      </Tooltip>
      </Show>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>Connect</DialogTitle>
        </DialogHeader>
        <Card class="overflow-y-auto shrink">
          <ul class="grid relative shrink gap-0">
            <For
              each={Object.values(state.discoveredRadios)}
              fallback={
                <li class="flex p-2">
                  <div class="flex text-sm flex-col grow">
                    <div class="grow">
                      <Skeleton height={16} width={200} radius={10} />
                    </div>
                    <div class="grow">
                      <Skeleton height={16} width={100} radius={10} />
                    </div>
                  </div>
                  <Skeleton circle height={40} />
                </li>
              }
            >
              {(radio) => {
                return (
                  <li class="flex p-2 items-center gap-2 overflow-hidden">
                    <div class="flex flex-col items-center shrink basis-0 not-sm:hidden">
                      <img
                        src={`images/radios/${getModelInfo(radio.model).imageName}`}
                        alt={getModelInfo(radio.model).modelName}
                        class="shrink"
                      />
                      <div class="min-w-20 flex justify-around">
                        <Badge variant={STATUS_MAP[radio.status] ?? "warning"}>
                          {radio.status.replaceAll("_", "\xa0")}
                        </Badge>
                      </div>
                    </div>
                    <div class="flex text-sm flex-col grow justify-center">
                      <span class="font-semibold">{radio.model}</span>
                      <div class="inline-flex gap-1">
                        <span class="truncate">
                          {[
                            radio.nickname?.replaceAll("_", "\xa0"),
                            radio.callsign,
                          ]
                            .filter(Boolean)
                            .join("\xa0|\xa0")}
                        </span>
                      </div>
                      <span class="text-muted-foreground">{radio.host}</span>
                    </div>
                    <Show when={ycRestricted() ? undefined : radio.guiClients}>
                      {(guiClients) => (
                        <div>
                          <DropdownMenu>
                            <DropdownMenuTrigger
                              as={Button<"button">}
                              variant="destructive"
                              size="icon"
                              class="bg-warning text-warning-foreground [&_svg]:size-full p-2"
                            >
                              <MdiMinusNetworkOutline />
                            </DropdownMenuTrigger>
                            <DropdownMenuContent class="overflow-visible">
                              <DropdownMenuArrow />
                              <DropdownMenuLabel>
                                {radio.licensedClients - radio.availableClients}
                                /{radio.licensedClients} Clients Connected
                              </DropdownMenuLabel>
                              <DropdownMenuSeparator />
                              <Key each={guiClients()} by="clientHandle">
                                {(guiClient) => (
                                  <DropdownMenuItem
                                    onSelect={() => {
                                      console.log(
                                        "Disconnecting client",
                                        guiClient(),
                                      );
                                      client()
                                        .disconnectClient(
                                          radio,
                                          guiClient().clientHandle,
                                        )
                                        .then(console.log)
                                        .catch(console.error);
                                    }}
                                  >
                                    Disconnect{" "}
                                    {guiClient().program ?? "Unknown"} (
                                    {guiClient().station ??
                                      guiClient().host ??
                                      guiClient().ip}
                                    )
                                  </DropdownMenuItem>
                                )}
                              </Key>
                            </DropdownMenuContent>
                          </DropdownMenu>
                        </div>
                      )}
                    </Show>
                    <div>
                      <Button
                        size="icon"
                        classList={{
                          "bg-success text-success-foreground":
                            radio.availableClients > 0,
                          "bg-warning text-warning-foreground":
                            !radio.availableClients,
                        }}
                        class="[&_svg]:size-full p-2"
                        disabled={
                          state.connectModal.status ===
                            ConnectionState.connecting ||
                          radio.status !== "Available"
                        }
                        onClick={() => {
                          if (
                            state.connectModal.status !==
                            ConnectionState.disconnected
                          )
                            return;
                          connect({ host: radio.host, port: radio.port });
                        }}
                      >
                        <Show
                          when={
                            state.connectModal.status ===
                              ConnectionState.connecting &&
                            state.connectModal.selectedRadio === radio.host
                          }
                          fallback={<MdiPlusNetworkOutline />}
                        >
                          <ProgressCircle
                            size="xs"
                            value={state.connectModal.stage * 33.33}
                          />
                        </Show>
                      </Button>
                    </div>
                  </li>
                );
              }}
            </For>
          </ul>
        </Card>
      </DialogContent>
    </Dialog>
    </>
  );
}
