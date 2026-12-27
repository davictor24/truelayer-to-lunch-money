import * as React from 'react';
import { Fragment, useRef, useState } from 'react';
import {
  Container,
  Flex,
  Stack,
  VStack,
  Icon,
  Divider,
  useColorModeValue,
  Avatar,
  Text,
  HStack,
  useDisclosure,
  Button,
  Modal,
  ModalBody,
  ModalCloseButton,
  ModalContent,
  ModalFooter,
  ModalHeader,
  ModalOverlay,
  AlertDialog,
  AlertDialogOverlay,
  AlertDialogContent,
  AlertDialogHeader,
  AlertDialogFooter,
  Badge,
} from '@chakra-ui/react';
import { FaRegClock } from 'react-icons/fa';
import dayjs from 'dayjs';
import relativeTime from 'dayjs/plugin/relativeTime';
import { Connection } from '../services/truelayer';

dayjs.extend(relativeTime);

const WARN_DAYS = 7;

/** A short warning for a connection that has expired or expires within a week. */
export function expiryWarning(expiresAt: number, now = Date.now()) {
  if (expiresAt <= now) return { label: 'Expired', color: 'red' };
  const days = dayjs(expiresAt).startOf('day').diff(dayjs(now).startOf('day'), 'day');
  if (days > WARN_DAYS) return undefined;
  if (days === 0) return { label: 'Expires today', color: 'orange' };
  return { label: `Expires in ${days} ${days === 1 ? 'day' : 'days'}`, color: 'orange' };
}

interface ConnectionsProps {
  connections: Connection[];
  connect: (name: string) => void;
  disconnect: (name: string) => void;
  sync: (name: string) => void;
  syncing?: string[];
  syncingAll?: boolean;
}

export default function Connections(props: ConnectionsProps) {
  const {
    connections,
    connect,
    disconnect,
    sync,
    syncing = [],
    syncingAll = false,
  } = props;
  const { isOpen, onOpen, onClose } = useDisclosure();
  const [openedConnection, setOpenedConnection] = useState<Connection | undefined>();
  const confirm = useDisclosure();
  const cancelRef = useRef<HTMLButtonElement>(null);

  const handleOpen = (connectionIdx: number) => {
    setOpenedConnection(connections[connectionIdx]);
    onOpen();
  };

  const handleConnect = (name: string) => {
    onClose();
    connect(name);
  };

  const handleDisconnect = (name: string) => {
    confirm.onClose();
    onClose();
    disconnect(name);
  };

  const handleSync = (name: string) => {
    onClose();
    sync(name);
  };

  return (
    <Container p={{ base: 5, md: 10 }}>
      <VStack
        boxShadow={useColorModeValue(
          '2px 6px 8px rgba(160, 174, 192, 0.6)',
          '2px 6px 8px rgba(9, 17, 28, 0.9)',
        )}
        bg={useColorModeValue('gray.100', 'gray.800')}
        rounded="md"
        overflow="hidden"
        spacing={0}
      >
        {connections.map((connection, index) => {
          const warning = expiryWarning(connection.expires_at);
          return (
            <Fragment key={connection.name}>
              <Flex
                w="100%"
                justify="space-between"
                alignItems="center"
                cursor="pointer"
                _hover={{ bg: 'gray.200' }}
                _dark={{ _hover: { bg: 'gray.700' } }}
                onClick={() => handleOpen(index)}
              >
                <Stack spacing={0} direction="row" alignItems="center">
                  <Flex p={4}>
                    <Avatar size="md" name={connection.provider.name} src={connection.provider.logo_url} />
                  </Flex>
                  <Flex direction="column" p={2}>
                    <HStack>
                      <Text
                        color="black"
                        _dark={{ color: 'white' }}
                        fontSize={{ base: 'sm', sm: 'md', md: 'lg' }}
                        fontWeight="600"
                      >
                        {connection.name}
                      </Text>
                      {warning && <Badge colorScheme={warning.color}>{warning.label}</Badge>}
                    </HStack>
                    <HStack>
                      <Icon as={FaRegClock} color="blue.400" />
                      <Text
                        color="gray.400"
                        _dark={{ color: 'gray.200' }}
                        fontSize={{ base: 'sm', sm: 'md' }}
                      >
                        {dayjs(new Date(connection.last_synced)).from(new Date())}
                      </Text>
                    </HStack>
                  </Flex>
                </Stack>
              </Flex>
              {connections.length - 1 !== index && <Divider m={0} />}
            </Fragment>
          );
        })}
      </VStack>
      {openedConnection
        && (
          <Modal onClose={onClose} isOpen={isOpen} isCentered closeOnOverlayClick={false}>
            <ModalOverlay />
            <ModalContent>
              <ModalHeader>{openedConnection.name}</ModalHeader>
              <ModalCloseButton />
              <ModalBody>
                Last synced:&nbsp;
                {dayjs(new Date(openedConnection.last_synced)).from(new Date())}
                <br />
                Expires:&nbsp;
                {dayjs(new Date()).to(new Date(openedConnection.expires_at))}
              </ModalBody>
              <ModalFooter>
                <Stack direction="row">
                  <Button
                    onClick={() => handleSync(openedConnection.name)}
                    isLoading={syncingAll || syncing.includes(openedConnection.name)}
                  >
                    Sync
                  </Button>
                  <Button onClick={() => handleConnect(openedConnection.name)}>Authenticate</Button>
                  <Button onClick={confirm.onOpen} colorScheme="red">Disconnect</Button>
                </Stack>
              </ModalFooter>
            </ModalContent>
          </Modal>
        )}
      {openedConnection
        && (
          <AlertDialog
            isOpen={confirm.isOpen}
            leastDestructiveRef={cancelRef}
            onClose={confirm.onClose}
            isCentered
          >
            <AlertDialogOverlay>
              <AlertDialogContent>
                <AlertDialogHeader>{`Disconnect ${openedConnection.name}?`}</AlertDialogHeader>
                <AlertDialogFooter>
                  <Button ref={cancelRef} onClick={confirm.onClose}>Cancel</Button>
                  <Button
                    onClick={() => handleDisconnect(openedConnection.name)}
                    colorScheme="red"
                    ml={3}
                  >
                    Disconnect
                  </Button>
                </AlertDialogFooter>
              </AlertDialogContent>
            </AlertDialogOverlay>
          </AlertDialog>
        )}
    </Container>
  );
}
