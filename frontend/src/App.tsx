import * as React from 'react';
import {
  useRef, useState, useEffect, useCallback,
} from 'react';
import {
  ChakraProvider,
  Box,
  Text,
  Grid,
  theme,
  IconButton,
  useDisclosure,
  Button,
  Modal,
  ModalBody,
  ModalCloseButton,
  ModalContent,
  ModalFooter,
  ModalHeader,
  ModalOverlay,
  Input,
  useToast,
} from '@chakra-ui/react';
import { FaPlus, FaSync } from 'react-icons/fa';
import ColorModeSwitcher from './components/ColorModeSwitcher';
import Connections from './components/Connections';
import truelayerService, { Connection } from './services/truelayer';

export default function App() {
  const { isOpen, onOpen, onClose } = useDisclosure();
  const initialRef = useRef(null);
  const [connections, setConnections] = useState<Connection[]>([]);
  const [newConnectionName, setNewConnectionName] = useState<string>('');
  const [loadFailed, setLoadFailed] = useState(false);
  const [syncingAll, setSyncingAll] = useState(false);
  const [syncingNames, setSyncingNames] = useState<string[]>([]);
  const toast = useToast();

  const handleOpen = () => {
    setNewConnectionName('');
    onOpen();
  };

  const getConnections = useCallback((showToast = false) => {
    const promise = async () => {
      try {
        setConnections(await truelayerService.getConnections());
        setLoadFailed(false);
      } catch (err) {
        setLoadFailed(true);
        throw err;
      }
    };

    if (showToast) {
      toast.promise(promise(), {
        success: { title: 'Connections fetched successfully', description: 'Looks great', duration: 2000 },
        error: (err) => ({ title: 'An error occurred', description: err.message }),
        loading: { title: 'Fetching connections...', description: 'Please wait' },
      });
    } else {
      promise().catch((err) => {
        toast({ status: 'error', title: 'An error occurred', description: err.message });
      });
    }
  }, [toast]);

  // The toast already shows any error, so only refresh after a success
  const refreshAfter = (promise: Promise<void>) => {
    promise.then(() => getConnections(), () => undefined);
  };

  const connect = (name: string) => {
    onClose();
    toast.promise(truelayerService.connect(name), {
      success: { title: 'Preparing to connect...', description: 'You will be redirected to TrueLayer' },
      error: (err) => ({ title: 'An error occurred', description: err.message }),
      loading: { title: 'Preparing to connect...', description: 'Please wait' },
    });
  };

  const disconnect = (name: string) => {
    const promise = truelayerService.disconnect(name);
    toast.promise(promise, {
      success: { title: 'Disconnected successfully', description: 'Looks great', duration: 2000 },
      error: (err) => ({ title: 'An error occurred', description: err.message }),
      loading: { title: 'Disconnecting...', description: 'Please wait' },
    });
    refreshAfter(promise);
  };

  const sync = (name: string) => {
    setSyncingNames((names) => [...names, name]);
    const promise = truelayerService.sync(name);
    const done = () => setSyncingNames((names) => names.filter((n) => n !== name));
    promise.then(done, done);
    toast.promise(promise, {
      success: { title: 'Sync successful', description: 'Looks great', duration: 2000 },
      error: (err) => ({ title: 'Sync failed', description: err.message }),
      loading: { title: 'Syncing...', description: 'Please wait' },
    });
    refreshAfter(promise);
  };

  const syncAll = () => {
    setSyncingAll(true);
    const promise = truelayerService.syncAll();
    const done = () => setSyncingAll(false);
    promise.then(done, done);
    toast.promise(promise, {
      success: { title: 'Sync successful', description: 'Looks great', duration: 2000 },
      error: (err) => ({ title: 'Sync failed', description: err.message }),
      loading: { title: 'Syncing all connections...', description: 'Please wait' },
    });
    refreshAfter(promise);
  };

  useEffect(() => {
    getConnections(true);
  }, [getConnections]);

  return (
    <ChakraProvider theme={theme}>
      <Box fontSize="xl">
        <Grid minH="100vh" p={4}>
          <ColorModeSwitcher justifySelf="flex-end" />
          <Text align="center" fontSize="4xl">
            Connections
            &nbsp;
            <IconButton aria-label="Add connection" size="lg" onClick={handleOpen} icon={<FaPlus />} />
            &nbsp;
            <IconButton
              aria-label="Sync all connections"
              size="lg"
              onClick={syncAll}
              icon={<FaSync />}
              isLoading={syncingAll}
              isDisabled={syncingAll || syncingNames.length > 0}
            />
          </Text>
          {loadFailed && (
            <Box textAlign="center">
              <Text fontSize="md" mb={2}>Couldn&apos;t load connections</Text>
              <Button onClick={() => getConnections(true)}>Try again</Button>
            </Box>
          )}
          {!loadFailed && connections.length > 0 && (
            <Connections
              connections={connections}
              connect={connect}
              disconnect={disconnect}
              sync={sync}
              syncing={syncingNames}
              syncingAll={syncingAll}
            />
          )}
          {!loadFailed && connections.length === 0 && (
            <Text align="center" fontSize="md">No connections</Text>
          )}
        </Grid>
      </Box>
      {isOpen
        && (
          <Modal
            initialFocusRef={initialRef}
            onClose={onClose}
            isOpen={isOpen}
            isCentered
            closeOnOverlayClick={false}
          >
            <ModalOverlay />
            <ModalContent>
              <ModalHeader>New bank connection</ModalHeader>
              <ModalCloseButton />
              <ModalBody>
                <Input
                  ref={initialRef}
                  onChange={(e) => setNewConnectionName(e.currentTarget.value)}
                  placeholder="Name e.g. 'My Monzo account'"
                />
              </ModalBody>
              <ModalFooter>
                <Button
                  onClick={() => connect(newConnectionName.trim())}
                  isDisabled={newConnectionName.trim().length === 0}
                >
                  Next
                </Button>
              </ModalFooter>
            </ModalContent>
          </Modal>
        )}
    </ChakraProvider>
  );
}
