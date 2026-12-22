#import "WCRuntimeProperties.h"

#import "WCHTTPRequest.h"
#import "WCChannelRequest.h"
#import "WCOptions.h"
#import "WCQueuedMap.h"
#import "WCWebChannelClient.h"
#import "WCWebChannelClientInternal.h"

static WCRequestError WCToRequestError(WCChannelRequestError error) {
  switch (error) {
    case WCChannelRequestErrorUnknown:
      return WCRequestErrorNone;
    case WCChannelRequestErrorStatus:
      return WCRequestErrorStatus;
    case WCChannelRequestErrorNoData:
      return WCRequestErrorNoData;
    case WCChannelRequestErrorTimeout:
      return WCRequestErrorTimeout;
    case WCChannelRequestErrorUnknownSessionId:
      return WCRequestErrorUnknownSessionID;
    case WCChannelRequestErrorBadData:
      return WCRequestErrorBadData;
    case WCChannelRequestErrorHandlerException:
      return WCRequestErrorHandlerException;
    case WCChannelRequestErrorBrowserOffline:
      return WCRequestErrorBrowserOffline;
  }
  return WCRequestErrorNone;
}

static WCTransportError WCToTransportError(WCRequestErrorCode error) {
  switch (error) {
    case WCRequestErrorCodeNoError:
      return WCTransportErrorNone;
    case WCRequestErrorCodeAccessDenied:
      return WCTransportErrorAccessDenied;
    case WCRequestErrorCodeFileNotFound:
      return WCTransportErrorFileNotFound;
    case WCRequestErrorCodeFfSlientError:
      return WCTransportErrorSilentError;
    case WCRequestErrorCodeCustomError:
      return WCTransportErrorCustomError;
    case WCRequestErrorCodeException:
      return WCTransportErrorException;
    case WCRequestErrorCodeHTTPError:
      return WCTransportErrorHTTPError;
    case WCRequestErrorCodeAbort:
      return WCTransportErrorAbort;
    case WCRequestErrorCodeTimeout:
      return WCTransportErrorTimeout;
    case WCRequestErrorCodeOffline:
      return WCTransportErrorOffline;
  }
  return WCTransportErrorNone;
}

@implementation WCLastError

- (instancetype)init {
  return [self initWithStatusCode:-1
                     requestError:WCRequestErrorNone
                   transportError:WCTransportErrorNone];
}

- (instancetype)initWithStatusCode:(int)statusCode
                      requestError:(WCRequestError)requestError
                    transportError:(WCTransportError)transportError {
  self = [super init];
  if (self) {
    _statusCode = statusCode;
    _requestError = requestError;
    _transportError = transportError;
  }
  return self;
}

- (id)copyWithZone:(NSZone *)zone {
  return self;
}

- (BOOL)isEqual:(id)object {
  if (self == object) {
    return YES;
  }
  if (![object isKindOfClass:[WCLastError class]]) {
    return NO;
  }
  WCLastError *other = object;
  return _statusCode == other->_statusCode && _requestError == other->_requestError &&
         _transportError == other->_transportError;
}

- (NSUInteger)hash {
  NSUInteger result = (NSUInteger)_statusCode;
  result = 31 * result + (NSUInteger)_requestError;
  result = 31 * result + (NSUInteger)_transportError;
  return result;
}

- (NSString *)description {
  return [NSString
      stringWithFormat:@"<WCLastError: statusCode=%d requestError=%ld transportError=%ld>",
                       _statusCode, (long)_requestError, (long)_transportError];
}

@end

@interface WCRuntimeProperties ()
@end

@implementation WCRuntimeProperties {
  __weak WCWebChannelClientInternal *_channel;
}

- (instancetype)initWithChannel:(WCWebChannelClientInternal *)channel {
  self = [super init];
  if (self) {
    _channel = channel;
  }
  return self;
}

- (int)lastStatusCode {
  return _channel.lastStatusCode;
}

- (BOOL)isBackChannelBinaryEncodingEnabled {
  return _channel.isBackChannelBinaryEncodingEnabled;
}

- (WCLastError *)lastError {
  WCWebChannelClientInternal *channel = _channel;
  if (channel == nil || channel.clientNetworking != WCClientNetworkingMobile) {
    return [[WCLastError alloc] init];
  }
  WCChannelLastError error = channel.lastError;
  return [[WCLastError alloc] initWithStatusCode:error.statusCode
                                    requestError:WCToRequestError(error.requestError)
                                  transportError:WCToTransportError(error.transportError)];
}

- (NSArray<NSString *> *)nonAckedMessages {
  WCWebChannelClientInternal *channel = _channel;
  if (channel == nil || channel.clientNetworking != WCClientNetworkingMobile) {
    return @[];
  }
  if (channel.state == WCWebChannelClientStateClosed && !channel.hasNonAckedMapsAtClose) {
    return @[];
  }
  NSArray<WCQueuedMap *> *sortedMaps = [channel.nonAckedMaps
      sortedArrayUsingComparator:^NSComparisonResult(WCQueuedMap *lhs, WCQueuedMap *rhs) {
        if (lhs.mapID < rhs.mapID) {
          return NSOrderedAscending;
        }
        if (lhs.mapID > rhs.mapID) {
          return NSOrderedDescending;
        }
        return NSOrderedSame;
      }];
  NSMutableArray<id> *nonAckedMessages = [NSMutableArray arrayWithCapacity:sortedMaps.count];
  for (WCQueuedMap *queuedMap in sortedMaps) {
    id rawData = queuedMap.map[kRawDataKey];
    if (rawData != nil) {
      [nonAckedMessages addObject:rawData];
    }
  }
  return [nonAckedMessages copy];
}

- (void)commit:(WCAckCommitCallbackBlock)ackCommitCallbackBlock {
  _channel.forwardChannelFlushedCallback = ackCommitCallbackBlock;
}


@end
