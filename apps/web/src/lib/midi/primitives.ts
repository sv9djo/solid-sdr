import { ReactiveMap } from "@solid-primitives/map";
import { type Accessor, batch, createMemo, createSignal } from "solid-js";
import { showToast } from "~/components/ui/toast";
import { synchronizeMaps } from "../utils";

const inputs = new ReactiveMap<string, MIDIInput>();
const outputs = new ReactiveMap<string, MIDIOutput>();
const [access, setAccess] = createSignal<MIDIAccess | undefined>();
const [error, setError] = createSignal<Error | undefined>();

let accessRequest: Promise<MIDIAccess | undefined> | undefined;
let attachedAccess: MIDIAccess | undefined;

function syncPorts(midi?: MIDIAccess) {
  synchronizeMaps(inputs, midi?.inputs);
  synchronizeMaps(outputs, midi?.outputs);
}

function onStateChange() {
  syncPorts(attachedAccess);
  for (const id of inputErrors.keys().toArray()) {
    const input = inputs.get(id);
    if (input) checkInput(input);
    else inputErrors.delete(id);
  }
}

function ensureMIDIAccess(options?: MIDIOptions) {
  if (accessRequest || typeof navigator === "undefined") return accessRequest;
  if (!navigator.requestMIDIAccess) return;

  accessRequest = navigator.requestMIDIAccess(options).then(
    (midi) => {
      if (attachedAccess !== midi) {
        attachedAccess?.removeEventListener("statechange", onStateChange);
        attachedAccess = midi;
        midi.addEventListener("statechange", onStateChange);
      }
      batch(() => {
        setError(undefined);
        setAccess(midi);
        syncPorts(midi);
      });
      return midi;
    },
    (error: Error) => {
      setError(error);
      // Chrome rejects with InvalidStateError when the platform MIDI service
      // fails to start, which outlives any one mount. Dropping the memo lets
      // the next caller try again instead of inheriting the failure.
      accessRequest = undefined;
      console.error("Error initializing MIDI support", error);
      showToast({
        title: "MIDI Error",
        description: error.message,
        variant: "error",
      });
      return undefined;
    },
  );

  return accessRequest;
}

// Youth Console 8.2.3: Chrome lists a controller that another program holds open (the YC Link
// MIDI controller, DJ software) but never delivers its messages, so "Add Mapping" waited for input
// forever and no action could be picked. Open each input explicitly and keep the reason when it
// cannot be opened or stays disconnected.
const inputErrors = new ReactiveMap<string, string>();

function checkInput(input: MIDIInput) {
  if (input.state === "connected" && input.connection === "open") {
    inputErrors.delete(input.id);
  } else if (input.state === "disconnected") {
    inputErrors.set(input.id, "the device is not available to the browser");
  }
}

export function openMIDIInput(input: MIDIInput) {
  input.open().then(
    () => checkInput(input),
    (error: Error) => {
      console.error(`MIDI: cannot open ${input.name}`, error);
      inputErrors.set(input.id, error?.message || "the device is in use");
    },
  );
}

export const midiInputErrors = inputErrors;

export function createMIDIAccess(
  options?: MIDIOptions,
): Accessor<MIDIAccess | undefined> {
  void ensureMIDIAccess(options);
  return access;
}

export function createMIDIPorts(options?: MIDIOptions) {
  void ensureMIDIAccess(options);
  return { inputs, outputs, error };
}

export function createReactiveMIDIAccess(
  options?: MIDIOptions,
): Accessor<MIDIAccess | undefined> {
  const midiAccess = createMIDIAccess(options);

  const accessProxy = createMemo(() => {
    const midi = midiAccess();
    if (!midi) return undefined;

    return new Proxy(midi, {
      get(target, prop, receiver) {
        if (prop === "inputs") return inputs;
        if (prop === "outputs") return outputs;
        return Reflect.get(target, prop, receiver);
      },
    });
  });

  return accessProxy;
}
