import { EventEmitter } from 'events';
import { Duplex } from 'stream';
import LineTransform from './linetransform';

/**
 * Throws if the connection was already lost. Piping from it then would neither
 * end nor fail the destination.
 */
export function checkConnected(socket: Duplex): void {
  if (socket.destroyed && !socket.readableEnded) {
    throw socket.errored ?? new Error('Connection closed');
  }
}

/**
 * Pipes `socket` into `transform`, for commands that hand out the transform
 * instead of the socket. `pipe()` alone doesn't tell the socket that whoever
 * has the transform ended or destroyed it, and the command would keep running
 * on the device.
 */
export function pipeSocket(socket: Duplex, transform: LineTransform): LineTransform {
  checkConnected(socket);
  const close = () => {
    // Data that still arrives would be an error once the transform has ended.
    socket.unpipe(transform);
    socket.destroy();
  };
  // 'finish' would be too late: it waits until everything has been read.
  const end = transform.end;
  transform.end = function (...args: Parameters<typeof end>) {
    close();
    return end.apply(transform, args);
  } as typeof end;
  transform.on('close', close);
  return socket.pipe(transform);
}

/**
 * Calls `lost` when the connection fails, with the error if `consumer` has an
 * 'error' listener. Without one the error stays unhandled on the socket, so
 * that `Connection` reports it on the client, as for commands that hand out
 * the socket itself.
 */
export function onSocketError(socket: Duplex, consumer: EventEmitter, lost: (err?: Error) => void): void {
  const listener = (err: Error) => {
    // Also removes the 'error' listener that pipe() adds to its destination.
    socket.unpipe();
    if (consumer.listenerCount('error') > 0) {
      lost(err);
    } else {
      // Connection counts the listeners that are left, and has to come later.
      socket.removeListener('error', listener);
      lost();
    }
  };
  socket.prependListener('error', listener);
}
